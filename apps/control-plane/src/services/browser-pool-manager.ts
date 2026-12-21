import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import Docker from "dockerode";
import type {
  BrowserLeaseScopeKind,
  BrowserPoolSlotSummary,
  BrowserPoolStatusSummary,
  BrowserProfileSummary
} from "@tracking-harness/protocol";
import type { ControlPlaneDatabase } from "../db/client.js";
import { decryptSecret, encryptSecret } from "../db/crypto.js";
import { HttpError, newId, toIso, toNullableIso } from "../errors.js";
import type { AuditService } from "./audit-service.js";
import { DistributedLeaseController } from "./lease-service.js";

/** Playwright StorageState 通用 JSON 结构（含 Cookies、localStorage 与 IndexedDB）。 */
export interface BrowserStorageState {
  cookies: Array<Record<string, unknown>>;
  origins: Array<Record<string, unknown>>;
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function isRestrictedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true;
  }
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function parseIpv6Hextets(rawIp: string): number[] | null {
  const withoutZone = rawIp.split("%")[0] ?? rawIp;
  const lower = withoutZone.toLowerCase();
  if (net.isIP(lower) !== 6) return null;

  let working = lower;
  const lastColon = working.lastIndexOf(":");
  const tail = lastColon >= 0 ? working.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    const v4Parts = tail.split(".").map((n) => Number(n));
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((v4Parts[0]! << 8) | v4Parts[1]!).toString(16);
    const lo = ((v4Parts[2]! << 8) | v4Parts[3]!).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const full = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  const nums = full.map((part) => Number.parseInt(part, 16));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

/**
 * 判断 IPv4/IPv6 地址是否属于内网、回环、元数据或保留段（含 `::ffff:7f00:1` 等十六进制压缩 IPv4-mapped IPv6）。
 * @author ding.shichen
 */
export function isRestrictedBrowserIp(rawIp: string): boolean {
  const cleaned = normalizeHostname(rawIp.split("%")[0] ?? rawIp);
  const ipType = net.isIP(cleaned);
  if (ipType === 4) {
    const [a, b, c, d] = cleaned.split(".").map((n) => Number(n));
    return isRestrictedIpv4Octets(a!, b!, c!, d!);
  }
  if (ipType === 6) {
    const h = parseIpv6Hextets(cleaned);
    if (!h) return true;
    if (h.every((x) => x === 0)) return true; // ::
    if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true; // ::1

    if (h.slice(0, 6).every((x) => x === 0)) return true; // ::/96 (IPv4-compatible IPv6 已废弃)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true; // RFC 8215 local NAT64
    if (h[0] === 0x2001 && h[1] === 0x0000) return true; // Teredo

    const isV4Mapped = h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff;
    const isV4Translated = h.slice(0, 4).every((x) => x === 0) && h[4] === 0xffff && h[5] === 0;
    const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0);
    if (isV4Mapped || isV4Translated || isNat64) {
      return isRestrictedIpv4Octets(
        (h[6]! >> 8) & 0xff,
        h[6]! & 0xff,
        (h[7]! >> 8) & 0xff,
        h[7]! & 0xff
      );
    }
    if (h[0] === 0x2002) {
      return isRestrictedIpv4Octets(
        (h[1]! >> 8) & 0xff,
        h[1]! & 0xff,
        (h[2]! >> 8) & 0xff,
        h[2]! & 0xff
      );
    }
    if ((h[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (含 fd00:ec2::254)
    if ((h[0]! & 0xffc0) === 0xfe80 || (h[0]! & 0xffc0) === 0xfec0) return true; // link/site local
    if ((h[0]! & 0xff00) === 0xff00) return true; // multicast
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
    return false;
  }
  return false;
}

/**
 * 校验浏览器目标 URL 安全性（防 SSRF：阻断内网管理段、回环地址、云元数据 IP 与 IPv4-mapped IPv6）。
 * 允许通过环境变量 BROWSER_SSRF_ALLOWLIST_HOSTS 配置组织内网测试白名单（逗号分隔）。
 * @author ding.shichen
 */
export function assertSafeBrowserTargetUrl(
  rawUrl: string,
  extraAllowlistHosts?: readonly string[]
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new HttpError(400, "INVALID_BROWSER_URL", "浏览器目标地址不能为空。");
  }
  if (trimmed === "about:blank") return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, "INVALID_BROWSER_URL", "无效的浏览器 URL 地址。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(
      400,
      "DISALLOWED_BROWSER_PROTOCOL",
      `不允许浏览器访问 ${parsed.protocol} 协议。`
    );
  }
  const hostname = normalizeHostname(parsed.hostname);
  const envAllow = (process.env.BROWSER_SSRF_ALLOWLIST_HOSTS ?? "")
    .split(",")
    .map((h) => normalizeHostname(h))
    .filter(Boolean);
  const allowSet = new Set([
    ...envAllow,
    ...(extraAllowlistHosts ?? []).map((h) => normalizeHostname(h)).filter(Boolean)
  ]);
  if (allowSet.has(hostname)) {
    return parsed.toString();
  }

  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "control-plane" ||
    hostname === "th-postgres" ||
    hostname === "th-edge" ||
    hostname === "metadata.google.internal" ||
    hostname.startsWith("th-sandbox-") ||
    hostname.startsWith("th-browser-") ||
    hostname.startsWith("th-control-plane-")
  ) {
    throw new HttpError(
      403,
      "BROWSER_SSRF_BLOCKED",
      `安全策略禁止浏览器访问内网或受保护主机：${hostname}`
    );
  }

  if (net.isIP(hostname) !== 0 && isRestrictedBrowserIp(hostname)) {
    throw new HttpError(
      403,
      "BROWSER_SSRF_BLOCKED",
      `安全策略禁止浏览器访问私网或元数据 IP：${hostname}`
    );
  }
  return parsed.toString();
}

/**
 * 在同步 URL 校验基础上执行异步 DNS 解析校验，阻断解析至私网/回环/元数据 IP 的域名。
 * @author ding.shichen
 */
export async function assertSafeBrowserTargetUrlWithDns(
  rawUrl: string,
  extraAllowlistHosts?: readonly string[],
  dnsLookup: (hostname: string) => Promise<Array<{ address: string; family: number }>> = (h) =>
    dns.lookup(h, { all: true, verbatim: true })
): Promise<string> {
  const safe = assertSafeBrowserTargetUrl(rawUrl, extraAllowlistHosts);
  if (safe === "about:blank") return safe;
  const parsed = new URL(safe);
  const hostname = normalizeHostname(parsed.hostname);
  const envAllow = (process.env.BROWSER_SSRF_ALLOWLIST_HOSTS ?? "")
    .split(",")
    .map((h) => normalizeHostname(h))
    .filter(Boolean);
  const allowSet = new Set([
    ...envAllow,
    ...(extraAllowlistHosts ?? []).map((h) => normalizeHostname(h)).filter(Boolean)
  ]);
  if (allowSet.has(hostname) || net.isIP(hostname) !== 0) {
    return safe;
  }
  const records = await dnsLookup(hostname).catch(() => null);
  if (records && records.length > 0) {
    for (const rec of records) {
      // 跳过透明代理 TUN Fake-IP 段（198.18.0.0/15），避免代理环境误杀所有公网域名 (@author ding.shichen)
      if (/^198\.1[89]\./.test(rec.address)) {
        continue;
      }
      if (isRestrictedBrowserIp(rec.address)) {
        throw new HttpError(
          403,
          "BROWSER_SSRF_BLOCKED",
          `域名 ${hostname} 解析到了受保护的内网或元数据 IP（${rec.address}），已阻断访问。`
        );
      }
    }
  }
  return safe;
}

export interface BrowserSlotDescriptor {
  slotId: string;
  containerId: string;
  internalUrl: string;
  token: string;
  image?: string;
  imageId?: string | null;
  status: "warming" | "idle" | "leased" | "takeover" | "draining" | "error";
  activeLeaseId?: string | null;
  sessionsServed: number;
  rssBytes?: number;
  createdAt: string;
  lastUsedAt?: string | null;
}

export interface OpenedSlotSession {
  leaseId: string;
  cdpWsUrl: string;
  status: "leased" | "takeover";
}

export interface OpenedSlotTakeover {
  leaseId: string;
  vncWsUrl: string;
  vncActive: boolean;
}

export interface ClosedSlotTakeover {
  leaseId: string | null;
  vncActive: boolean;
  storageState?: BrowserStorageState;
}

export interface ClosedSlotSession {
  leaseId: string | null;
  sessionsServed?: number;
  storageState?: BrowserStorageState;
}

export class SlotConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = "SlotConflictError";
  }
}

/**
 * 浏览器池底层槽位管理器接口（支持 Docker 容器池、外置槽位代理、禁用模式及未来 K8s/MicroVM 扩展）。
 * @author ding.shichen
 */
export interface IBrowserPoolManager {
  readonly mode: "docker" | "local" | "disabled";
  readonly targetImage?: string;
  listSlots(): Promise<BrowserSlotDescriptor[]>;
  allocateSlot(
    maxSlots: number,
    excludedSlotIds?: ReadonlySet<string>
  ): Promise<BrowserSlotDescriptor>;
  openSession(
    slot: BrowserSlotDescriptor,
    input: { leaseId: string; storageState?: BrowserStorageState; width?: number; height?: number }
  ): Promise<OpenedSlotSession>;
  openTakeover(slot: BrowserSlotDescriptor, leaseId: string): Promise<OpenedSlotTakeover>;
  closeTakeover(slot: BrowserSlotDescriptor, leaseId: string): Promise<ClosedSlotTakeover>;
  closeSession(
    slot: BrowserSlotDescriptor,
    leaseId: string,
    options?: { force?: boolean }
  ): Promise<ClosedSlotSession>;
  destroySlot(slotId: string): Promise<boolean>;
  ensureWarmPool(
    warmTarget: number,
    maxSlots: number,
    occupiedSlotIds?: ReadonlySet<string>
  ): Promise<number>;
  pruneOutdatedIdleSlots?(occupiedSlotIds?: ReadonlySet<string>): Promise<number>;
  close(): Promise<void>;
}

interface DockerBrowserPoolOptions {
  image?: string;
  networkName?: string;
  egressHttpProxy?: string;
  ssrfAllowlistHosts?: string;
  dockerSocketPath?: string;
  memoryBytes?: number;
  nanoCpus?: number;
  pidsLimit?: number;
  shmSizeBytes?: number;
  maxSessionsPerSlot?: number;
  ociRuntime?: string;
  fetchImpl?: typeof fetch;
}

async function postSlotJson<T>(
  slotUrl: string,
  token: string,
  endpointPath: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch
): Promise<T> {
  const res = await fetchImpl(`${slotUrl.replace(/\/+$/, "")}${endpointPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-browser-slot-token": token
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000)
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const msg =
      parsed && typeof parsed === "object" && "error" in parsed
        ? String((parsed as { error?: unknown }).error ?? `HTTP ${res.status}`)
        : `HTTP ${res.status}: ${text.slice(0, 200)}`;
    if (res.status === 409) {
      throw new SlotConflictError(`Browser slot ${endpointPath} conflict: ${msg}`);
    }
    throw new Error(`Browser slot ${endpointPath} failed: ${msg}`);
  }
  return parsed as T;
}

async function waitForSlotHealth(
  slotUrl: string,
  timeoutMs = 15_000,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(`${slotUrl.replace(/\/+$/, "")}/internal/health`, {
        signal: AbortSignal.timeout(1_500)
      });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Browser slot did not become healthy within ${timeoutMs}ms: ${slotUrl}`);
}

/**
 * 基于 Docker Engine API 的独立弹性浏览器槽位池管理器：
 * - 槽位容器仅接入专用隔离网络 `BROWSER_POOL_NETWORK`（默认 `th_browser_egress`），与 `th_sandbox_internal` 和 `th-postgres` 物理隔离；
 * - 非 root + CapDrop ALL + no-new-privileges 运行，仅 14320 端口承载强 Token 鉴权控制与 WS 隧道；
 * - 支持镜像版本检查、空闲槽位无损轮换与累计会话次数上限自动重建。
 * @author ding.shichen
 */
export class DockerBrowserPoolManager implements IBrowserPoolManager {
  readonly mode = "docker" as const;
  readonly targetImage: string;
  private readonly docker: Docker;
  private readonly networkName: string;
  private readonly egressHttpProxy?: string;
  private readonly ssrfAllowlistHosts?: string;
  private readonly memoryBytes: number;
  private readonly nanoCpus: number;
  private readonly pidsLimit: number;
  private readonly shmSizeBytes: number;
  private readonly maxSessionsPerSlot: number;
  private readonly ociRuntime?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly slots = new Map<string, BrowserSlotDescriptor>();
  private readonly slotProbeErrorCounts = new Map<string, number>();

  constructor(options: DockerBrowserPoolOptions = {}) {
    this.docker = new Docker(
      options.dockerSocketPath ? { socketPath: options.dockerSocketPath } : undefined
    );
    this.targetImage =
      options.image ?? process.env.BROWSER_SLOT_IMAGE ?? "tracking-harness/browser-slot:latest";
    // 槽位容器严禁挂入 th_sandbox_internal，仅接入专用隔离网络 th_browser_egress
    this.networkName =
      (
        options.networkName ??
        process.env.BROWSER_POOL_NETWORK ??
        process.env.BROWSER_EGRESS_NETWORK ??
        "th_browser_egress"
      ).trim() || "th_browser_egress";
    this.egressHttpProxy =
      (options.egressHttpProxy ?? process.env.BROWSER_EGRESS_HTTP_PROXY)?.trim() || undefined;
    this.ssrfAllowlistHosts =
      (options.ssrfAllowlistHosts ?? process.env.BROWSER_SSRF_ALLOWLIST_HOSTS)?.trim() || undefined;
    this.memoryBytes =
      options.memoryBytes ?? Number(process.env.BROWSER_SLOT_MEMORY_BYTES ?? 1536 * 1024 * 1024);
    this.nanoCpus =
      options.nanoCpus ?? Number(process.env.BROWSER_SLOT_NANO_CPUS ?? 1_500_000_000);
    this.pidsLimit = options.pidsLimit ?? Number(process.env.BROWSER_SLOT_PIDS_LIMIT ?? 256);
    this.shmSizeBytes =
      options.shmSizeBytes ?? Number(process.env.BROWSER_SLOT_SHM_BYTES ?? 512 * 1024 * 1024);
    this.maxSessionsPerSlot = Math.max(
      1,
      options.maxSessionsPerSlot ?? Number(process.env.BROWSER_SLOT_MAX_SESSIONS ?? 20)
    );
    this.ociRuntime =
      (options.ociRuntime ?? process.env.BROWSER_SLOT_OCI_RUNTIME)?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private resolveSlotHost(inspect: Docker.ContainerInspectInfo, name: string): string {
    if (process.env.SANDBOX_DOCKER_ADDRESS_MODE === "dns") {
      return name;
    }
    return (
      inspect.NetworkSettings.Networks?.[this.networkName]?.IPAddress ||
      inspect.NetworkSettings.IPAddress ||
      name
    );
  }

  private extractEnv(envList: string[] | undefined, key: string): string | undefined {
    const prefix = `${key}=`;
    return envList?.find((e) => e.startsWith(prefix))?.slice(prefix.length);
  }

  private async getTargetImageId(): Promise<string | null> {
    try {
      const info = await this.docker.getImage(this.targetImage).inspect();
      return info?.Id ?? null;
    } catch {
      return null;
    }
  }

  async syncFromDocker(): Promise<void> {
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: ["th.browserSlot=true"] }
    });
    const aliveIds = new Set<string>();
    for (const c of containers) {
      if (c.State !== "running") {
        // 仅清理 exited/dead 容器，绝不误删蓝绿另一实例刚 create 尚未完成 start 的槽位容器
        if (c.State === "exited" || c.State === "dead") {
          await this.docker.getContainer(c.Id).remove({ force: true }).catch(() => {});
        }
        continue;
      }
      const inspect = await this.docker.getContainer(c.Id).inspect().catch(() => null);
      if (!inspect) continue;
      const slotId =
        inspect.Config?.Labels?.["th.slotId"] || c.Names[0]?.replace(/^\//, "") || c.Id.slice(0, 12);
      const token = this.extractEnv(inspect.Config?.Env, "BROWSER_SLOT_INTERNAL_TOKEN") ?? "";
      const name = inspect.Name.replace(/^\//, "");
      const host = this.resolveSlotHost(inspect, name);
      const internalUrl = `http://${host}:14320`;
      aliveIds.add(slotId);
      const prev = this.slots.get(slotId);
      let status: BrowserSlotDescriptor["status"] = prev?.status ?? "idle";
      let activeLeaseId: string | null = prev?.activeLeaseId ?? null;
      let sessionsServed = prev?.sessionsServed ?? 0;
      let rssBytes = prev?.rssBytes;
      try {
        const res = await this.fetchImpl(`${internalUrl}/internal/status`, {
          headers: token ? { "x-browser-slot-token": token } : undefined,
          signal: AbortSignal.timeout(1_500)
        });
        if (res.ok) {
          this.slotProbeErrorCounts.set(slotId, 0);
          const st = (await res.json()) as {
            status?: "idle" | "leased" | "takeover";
            leaseId?: string | null;
            sessionsServed?: number;
            rssBytes?: number;
          };
          if (st.status) status = st.status;
          activeLeaseId = typeof st.leaseId === "string" ? st.leaseId : null;
          if (typeof st.sessionsServed === "number") sessionsServed = st.sessionsServed;
          if (typeof st.rssBytes === "number") rssBytes = st.rssBytes;
        } else {
          const fails = (this.slotProbeErrorCounts.get(slotId) ?? 0) + 1;
          this.slotProbeErrorCounts.set(slotId, fails);
          if (fails >= 3) {
            status = "error";
          }
        }
      } catch {
        const fails = (this.slotProbeErrorCounts.get(slotId) ?? 0) + 1;
        this.slotProbeErrorCounts.set(slotId, fails);
        if (fails >= 3) {
          status = "error";
        }
      }
      this.slots.set(slotId, {
        slotId,
        containerId: c.Id,
        internalUrl,
        token,
        image: inspect.Config?.Image || this.targetImage,
        imageId: inspect.Image || null,
        status,
        activeLeaseId,
        sessionsServed,
        rssBytes,
        createdAt: inspect.Created,
        lastUsedAt: prev?.lastUsedAt ?? null
      });
    }
    for (const id of [...this.slots.keys()]) {
      if (!aliveIds.has(id)) {
        this.slots.delete(id);
        this.slotProbeErrorCounts.delete(id);
      }
    }
  }

  private async spawnSlot(): Promise<BrowserSlotDescriptor> {
    const slotId = `slot_${crypto.randomBytes(4).toString("hex")}`;
    const name = `th-browser-${slotId}`;
    const token = crypto.randomBytes(32).toString("hex");
    const hostConfig: Docker.HostConfig = {
      NetworkMode: this.networkName,
      Memory: this.memoryBytes,
      NanoCpus: this.nanoCpus,
      PidsLimit: this.pidsLimit,
      ShmSize: this.shmSizeBytes,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      RestartPolicy: { Name: "no" },
      ...(this.ociRuntime ? { Runtime: this.ociRuntime } : {})
    };
    const container = await this.docker.createContainer({
      name,
      Image: this.targetImage,
      Env: [
        `BROWSER_SLOT_ID=${slotId}`,
        `BROWSER_SLOT_HOST=0.0.0.0`,
        `BROWSER_SLOT_PORT=14320`,
        `BROWSER_SLOT_CDP_PORT=9222`,
        `BROWSER_SLOT_VNC_PORT=5900`,
        `BROWSER_SLOT_NOVNC_PORT=6080`,
        `BROWSER_SLOT_INTERNAL_TOKEN=${token}`,
        `BROWSER_SLOT_ADVERTISE_HOST=${name}`,
        ...(this.egressHttpProxy ? [`BROWSER_EGRESS_HTTP_PROXY=${this.egressHttpProxy}`] : []),
        ...(this.ssrfAllowlistHosts
          ? [`BROWSER_SSRF_ALLOWLIST_HOSTS=${this.ssrfAllowlistHosts}`]
          : [])
      ],
      Labels: {
        "th.managed": "true",
        "th.browserSlot": "true",
        "th.slotId": slotId
      },
      HostConfig: hostConfig
    });
    await container.start();
    const inspect = await container.inspect();
    const host = this.resolveSlotHost(inspect, name);
    const internalUrl = `http://${host}:14320`;
    try {
      await waitForSlotHealth(internalUrl, 15_000, this.fetchImpl);
    } catch (err) {
      await container.remove({ force: true }).catch(() => {});
      throw err;
    }

    const descriptor: BrowserSlotDescriptor = {
      slotId,
      containerId: container.id,
      internalUrl,
      token,
      image: inspect.Config?.Image || this.targetImage,
      imageId: inspect.Image || null,
      status: "idle",
      activeLeaseId: null,
      sessionsServed: 0,
      createdAt: inspect.Created,
      lastUsedAt: null
    };
    this.slots.set(slotId, descriptor);
    return descriptor;
  }

  async listSlots(): Promise<BrowserSlotDescriptor[]> {
    await this.syncFromDocker().catch(() => {});
    return [...this.slots.values()];
  }

  async allocateSlot(
    maxSlots: number,
    excludedSlotIds?: ReadonlySet<string>
  ): Promise<BrowserSlotDescriptor> {
    await this.syncFromDocker().catch(() => {});
    for (const slot of this.slots.values()) {
      if (slot.status === "idle" && !slot.activeLeaseId && !excludedSlotIds?.has(slot.slotId)) {
        slot.status = "leased";
        slot.lastUsedAt = new Date().toISOString();
        return slot;
      }
    }
    if (this.slots.size >= maxSlots) {
      throw new HttpError(
        429,
        "BROWSER_POOL_EXHAUSTED",
        `全局浏览器池槽位已达上限（${maxSlots}），请稍后重试。`
      );
    }
    const created = await this.spawnSlot();
    created.status = "leased";
    created.lastUsedAt = new Date().toISOString();
    return created;
  }

  private normalizeSlotWsUrl(rawWsUrl: string, slotInternalUrl: string): string {
    try {
      const targetHost = new URL(slotInternalUrl).hostname;
      const parsed = new URL(rawWsUrl);
      if (targetHost) {
        parsed.hostname = targetHost;
      }
      return parsed.toString();
    } catch {
      return rawWsUrl;
    }
  }

  async openSession(
    slot: BrowserSlotDescriptor,
    input: { leaseId: string; storageState?: BrowserStorageState; width?: number; height?: number }
  ): Promise<OpenedSlotSession> {
    const res = await postSlotJson<OpenedSlotSession>(
      slot.internalUrl,
      slot.token,
      "/internal/session/open",
      {
        leaseId: input.leaseId,
        ...(input.storageState ? { storageState: input.storageState } : {}),
        ...(input.width ? { width: input.width } : {}),
        ...(input.height ? { height: input.height } : {})
      },
      this.fetchImpl
    );
    slot.status = "leased";
    slot.activeLeaseId = input.leaseId;
    slot.sessionsServed += 1;
    slot.lastUsedAt = new Date().toISOString();
    return {
      ...res,
      cdpWsUrl: this.normalizeSlotWsUrl(res.cdpWsUrl, slot.internalUrl)
    };
  }

  async openTakeover(slot: BrowserSlotDescriptor, leaseId: string): Promise<OpenedSlotTakeover> {
    const res = await postSlotJson<OpenedSlotTakeover>(
      slot.internalUrl,
      slot.token,
      "/internal/takeover/open",
      { leaseId },
      this.fetchImpl
    );
    slot.status = "takeover";
    return {
      ...res,
      vncWsUrl: this.normalizeSlotWsUrl(res.vncWsUrl, slot.internalUrl)
    };
  }

  async closeTakeover(slot: BrowserSlotDescriptor, leaseId: string): Promise<ClosedSlotTakeover> {
    const res = await postSlotJson<ClosedSlotTakeover>(
      slot.internalUrl,
      slot.token,
      "/internal/takeover/close",
      { leaseId },
      this.fetchImpl
    );
    slot.status = "leased";
    return res;
  }

  async closeSession(
    slot: BrowserSlotDescriptor,
    leaseId: string,
    options?: { force?: boolean }
  ): Promise<ClosedSlotSession> {
    const res = await postSlotJson<ClosedSlotSession>(
      slot.internalUrl,
      slot.token,
      "/internal/session/close",
      { leaseId, ...(options?.force ? { force: true } : {}) },
      this.fetchImpl
    );
    const nowIso = new Date().toISOString();
    const cached = this.slots.get(slot.slotId);
    const served =
      typeof res.sessionsServed === "number"
        ? res.sessionsServed
        : (cached?.sessionsServed ?? slot.sessionsServed);
    const reachedMaxSessions = served >= this.maxSessionsPerSlot;
    const nextStatus: BrowserSlotDescriptor["status"] = reachedMaxSessions ? "draining" : "idle";
    slot.status = nextStatus;
    slot.activeLeaseId = null;
    slot.sessionsServed = served;
    slot.lastUsedAt = nowIso;
    if (cached) {
      cached.status = nextStatus;
      cached.activeLeaseId = null;
      cached.sessionsServed = served;
      cached.lastUsedAt = nowIso;
    }
    // 达到 maxSessionsPerSlot 时先标记为 draining 并同步销毁容器，防止在 DB 释放租约后被新会话命中继而遭异步 remove 误杀 (@author ding.shichen)
    if (reachedMaxSessions) {
      await this.destroySlot(slot.slotId).catch(() => {});
    }
    return res;
  }

  async destroySlot(slotId: string): Promise<boolean> {
    const slot = this.slots.get(slotId);
    this.slots.delete(slotId);
    this.slotProbeErrorCounts.delete(slotId);
    if (!slot) {
      // 兜底：若当前蓝绿实例内存未缓存该槽位，按标签直接查找容器销毁
      const containers = await this.docker
        .listContainers({
          all: true,
          filters: { label: ["th.browserSlot=true", `th.slotId=${slotId}`] }
        })
        .catch(() => []);
      if (containers.length === 0) return false;
      for (const c of containers) {
        await this.docker.getContainer(c.Id).remove({ force: true }).catch(() => {});
      }
      return true;
    }
    await this.docker.getContainer(slot.containerId).remove({ force: true }).catch(() => {});
    return true;
  }

  async pruneOutdatedIdleSlots(occupiedSlotIds?: ReadonlySet<string>): Promise<number> {
    const targetImgId = await this.getTargetImageId();
    if (!targetImgId) return 0;
    await this.syncFromDocker().catch(() => {});
    let pruned = 0;
    for (const slot of [...this.slots.values()]) {
      if (
        slot.status === "idle" &&
        !slot.activeLeaseId &&
        !occupiedSlotIds?.has(slot.slotId) &&
        slot.imageId &&
        slot.imageId !== targetImgId
      ) {
        await this.destroySlot(slot.slotId).catch(() => {});
        pruned += 1;
      }
    }
    return pruned;
  }

  async ensureWarmPool(
    warmTarget: number,
    maxSlots: number,
    occupiedSlotIds?: ReadonlySet<string>
  ): Promise<number> {
    await this.syncFromDocker().catch(() => {});
    let idleCount = 0;
    for (const slot of [...this.slots.values()]) {
      if (slot.status === "error" && !occupiedSlotIds?.has(slot.slotId)) {
        await this.destroySlot(slot.slotId).catch(() => {});
        continue;
      }
      if (slot.status === "idle" && !slot.activeLeaseId && !occupiedSlotIds?.has(slot.slotId)) {
        idleCount += 1;
      }
    }
    let spawned = 0;
    while (idleCount < warmTarget && this.slots.size < maxSlots) {
      await this.spawnSlot();
      idleCount += 1;
      spawned += 1;
    }
    return spawned;
  }

  async close(): Promise<void> {
    // 蓝绿切流时保留运行中的浏览器槽位容器，不强杀进行中任务
  }
}

/**
 * 外置真实 BrowserSlotAgent 管理器（用于本地联调或独立部署的单/多节点真实槽位代理，绝不造假 CDP/Cookie）。
 * @author ding.shichen
 */
export class RemoteSlotAgentBrowserPoolManager implements IBrowserPoolManager {
  readonly mode = "local" as const;
  readonly targetImage = "external-browser-slot-agent";
  private readonly slots = new Map<string, BrowserSlotDescriptor>();
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    endpoints: Array<{ slotId?: string; url: string; token: string }>;
    fetchImpl?: typeof fetch;
  }) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    options.endpoints.forEach((ep, idx) => {
      const slotId = ep.slotId?.trim() || `ext_slot_${idx + 1}`;
      this.slots.set(slotId, {
        slotId,
        containerId: `external-${slotId}`,
        internalUrl: ep.url.replace(/\/+$/, ""),
        token: ep.token,
        image: this.targetImage,
        imageId: "external",
        status: "idle",
        activeLeaseId: null,
        sessionsServed: 0,
        createdAt: new Date().toISOString(),
        lastUsedAt: null
      });
    });
  }

  private readonly slotProbeErrorCounts = new Map<string, number>();

  private async refreshSlot(slot: BrowserSlotDescriptor): Promise<void> {
    try {
      const res = await this.fetchImpl(`${slot.internalUrl}/internal/status`, {
        headers: slot.token ? { "x-browser-slot-token": slot.token } : undefined,
        signal: AbortSignal.timeout(1_500)
      });
      if (res.ok) {
        this.slotProbeErrorCounts.set(slot.slotId, 0);
        const st = (await res.json()) as {
          status?: "idle" | "leased" | "takeover";
          leaseId?: string | null;
          sessionsServed?: number;
          rssBytes?: number;
        };
        if (st.status) slot.status = st.status;
        slot.activeLeaseId = typeof st.leaseId === "string" ? st.leaseId : null;
        if (typeof st.sessionsServed === "number") slot.sessionsServed = st.sessionsServed;
        if (typeof st.rssBytes === "number") slot.rssBytes = st.rssBytes;
      } else {
        const fails = (this.slotProbeErrorCounts.get(slot.slotId) ?? 0) + 1;
        this.slotProbeErrorCounts.set(slot.slotId, fails);
        if (fails >= 3) {
          slot.status = "error";
        }
      }
    } catch {
      const fails = (this.slotProbeErrorCounts.get(slot.slotId) ?? 0) + 1;
      this.slotProbeErrorCounts.set(slot.slotId, fails);
      if (fails >= 3) {
        slot.status = "error";
      }
    }
  }

  async listSlots(): Promise<BrowserSlotDescriptor[]> {
    await Promise.all([...this.slots.values()].map((s) => this.refreshSlot(s)));
    return [...this.slots.values()];
  }

  async allocateSlot(
    maxSlots: number,
    excludedSlotIds?: ReadonlySet<string>
  ): Promise<BrowserSlotDescriptor> {
    const slots = await this.listSlots();
    const limit = Math.min(maxSlots, slots.length);
    let usable = 0;
    for (const slot of slots) {
      if (usable >= limit) break;
      usable += 1;
      if (slot.status === "idle" && !slot.activeLeaseId && !excludedSlotIds?.has(slot.slotId)) {
        slot.status = "leased";
        slot.lastUsedAt = new Date().toISOString();
        return slot;
      }
    }
    throw new HttpError(
      429,
      "BROWSER_POOL_EXHAUSTED",
      `可用外部浏览器槽位已耗尽（上限 ${limit}），请稍后重试。`
    );
  }

  private normalizeSlotWsUrl(rawWsUrl: string, slotInternalUrl: string): string {
    try {
      const targetHost = new URL(slotInternalUrl).hostname;
      const parsed = new URL(rawWsUrl);
      if (targetHost) {
        parsed.hostname = targetHost;
      }
      return parsed.toString();
    } catch {
      return rawWsUrl;
    }
  }

  async openSession(
    slot: BrowserSlotDescriptor,
    input: { leaseId: string; storageState?: BrowserStorageState; width?: number; height?: number }
  ): Promise<OpenedSlotSession> {
    const res = await postSlotJson<OpenedSlotSession>(
      slot.internalUrl,
      slot.token,
      "/internal/session/open",
      {
        leaseId: input.leaseId,
        ...(input.storageState ? { storageState: input.storageState } : {}),
        ...(input.width ? { width: input.width } : {}),
        ...(input.height ? { height: input.height } : {})
      },
      this.fetchImpl
    );
    slot.status = "leased";
    slot.activeLeaseId = input.leaseId;
    slot.sessionsServed += 1;
    slot.lastUsedAt = new Date().toISOString();
    return {
      ...res,
      cdpWsUrl: this.normalizeSlotWsUrl(res.cdpWsUrl, slot.internalUrl)
    };
  }

  async openTakeover(slot: BrowserSlotDescriptor, leaseId: string): Promise<OpenedSlotTakeover> {
    const res = await postSlotJson<OpenedSlotTakeover>(
      slot.internalUrl,
      slot.token,
      "/internal/takeover/open",
      { leaseId },
      this.fetchImpl
    );
    slot.status = "takeover";
    return {
      ...res,
      vncWsUrl: this.normalizeSlotWsUrl(res.vncWsUrl, slot.internalUrl)
    };
  }

  async closeTakeover(slot: BrowserSlotDescriptor, leaseId: string): Promise<ClosedSlotTakeover> {
    const res = await postSlotJson<ClosedSlotTakeover>(
      slot.internalUrl,
      slot.token,
      "/internal/takeover/close",
      { leaseId },
      this.fetchImpl
    );
    slot.status = "leased";
    return res;
  }

  async closeSession(
    slot: BrowserSlotDescriptor,
    leaseId: string,
    options?: { force?: boolean }
  ): Promise<ClosedSlotSession> {
    const res = await postSlotJson<ClosedSlotSession>(
      slot.internalUrl,
      slot.token,
      "/internal/session/close",
      { leaseId, ...(options?.force ? { force: true } : {}) },
      this.fetchImpl
    );
    slot.status = "idle";
    slot.activeLeaseId = null;
    slot.lastUsedAt = new Date().toISOString();
    return res;
  }

  async destroySlot(slotId: string): Promise<boolean> {
    const slot = this.slots.get(slotId);
    if (!slot) return false;
    await postSlotJson(
      slot.internalUrl,
      slot.token,
      "/internal/session/close",
      { force: true },
      this.fetchImpl
    ).catch(() => {});
    slot.status = "idle";
    slot.activeLeaseId = null;
    return true;
  }

  async ensureWarmPool(): Promise<number> {
    return 0;
  }

  async close(): Promise<void> {}
}

/**
 * 禁用态浏览器池管理器（非 Docker 且未配置外部槽位代理时的默认安全占位）。
 * @author ding.shichen
 */
export class DisabledBrowserPoolManager implements IBrowserPoolManager {
  readonly mode = "disabled" as const;
  readonly targetImage = undefined;
  async listSlots(): Promise<BrowserSlotDescriptor[]> {
    return [];
  }
  async allocateSlot(): Promise<BrowserSlotDescriptor> {
    throw new HttpError(503, "BROWSER_POOL_DISABLED", "当前环境未启用独立浏览器池。");
  }
  async openSession(): Promise<OpenedSlotSession> {
    throw new HttpError(503, "BROWSER_POOL_DISABLED", "当前环境未启用独立浏览器池。");
  }
  async openTakeover(): Promise<OpenedSlotTakeover> {
    throw new HttpError(503, "BROWSER_POOL_DISABLED", "当前环境未启用独立浏览器池。");
  }
  async closeTakeover(): Promise<ClosedSlotTakeover> {
    return { leaseId: null, vncActive: false };
  }
  async closeSession(): Promise<ClosedSlotSession> {
    return { leaseId: null };
  }
  async destroySlot(): Promise<boolean> {
    return false;
  }
  async ensureWarmPool(): Promise<number> {
    return 0;
  }
  async close(): Promise<void> {}
}

export interface BrowserLeaseRow extends Record<string, unknown> {
  lease_id: string;
  org_id: string;
  user_id: string;
  scope_kind: BrowserLeaseScopeKind;
  scope_id: string;
  ticket_id: string | null;
  session_id: string | null;
  slot_id: string;
  slot_container_id: string;
  slot_internal_url: string;
  slot_cdp_ws_url: string;
  slot_vnc_ws_url: string | null;
  slot_token_encrypted: string;
  status:
    | "acquiring"
    | "active"
    | "takeover"
    | "closing_takeover"
    | "releasing"
    | "released"
    | "expired";
  takeover_reason: "captcha" | "login" | "mfa" | "manual" | null;
  takeover_url: string | null;
  takeover_attention_id: string | null;
  takeover_deadline_at: unknown;
  takeover_screenshot_encrypted: string | null;
  transition_started_at?: unknown;
  profile_base_version: number;
  skip_profile_save: boolean;
  last_heartbeat_at: unknown;
  expires_at: unknown;
  created_at: unknown;
  released_at: unknown;
}

export interface BrowserPoolServiceOptions {
  enabled?: boolean;
  encryptionKey?: string;
  warmTarget?: number;
  maxSlots?: number;
  reapIntervalMs?: number;
  instanceId?: string;
  leaseTtlMs?: number;
  leaseHeartbeatMs?: number;
  /** 当处于人工接管中的租约因超时或槽位失联被回收时回调，用于清理僵尸卡片与中止等待。 */
  onTakeoverLeaseExpired?: (lease: BrowserLeaseRow) => Promise<void> | void;
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "23505") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("duplicate key") || msg.includes("uq_cc_browser_leases_active_slot");
}

const MAX_TAKEOVER_SCREENSHOT_CHARS = 3 * 1024 * 1024;
const STALE_TRANSITION_SEC = 60;
const LEASE_HISTORY_RETENTION_DAYS = 7;

/**
 * 统一弹性浏览器池治理与租约编排服务（BrowserPoolService）：
 * - 以 PostgreSQL 事务行锁 + 唯一部分索引作为槽位分配与组织配额的唯一权威协调点；
 * - 原子化释放与乐观锁版本控制（防多工单 LWW 覆盖，防 aborted 污染）；
 * - 严格执行人工接管绝对超时（心跳不无限顺延）与过期僵尸卡片联动清理；
 * - 接管预览图 AES-256-GCM 加密暂存按权读取，严禁向群聊广播明文截图；
 * - 管理员视图与强制回收严格区分 org_admin 与 platform_admin 租户边界。
 * @author ding.shichen
 */
export class BrowserPoolService {
  readonly enabled: boolean;
  private readonly encryptionKey?: string;
  private readonly warmTarget: number;
  private readonly maxSlots: number;
  private readonly reapIntervalMs: number;
  private readonly leaderLease: DistributedLeaseController | null;
  private onTakeoverLeaseExpired?: (lease: BrowserLeaseRow) => Promise<void> | void;
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private maintenanceRunning = false;
  private stopped = false;

  constructor(
    private readonly db: ControlPlaneDatabase,
    readonly manager: IBrowserPoolManager,
    private readonly audit: AuditService,
    options: BrowserPoolServiceOptions = {}
  ) {
    // 默认关闭，必须显式启用且底层管理器非 disabled
    this.enabled =
      options.enabled !== undefined
        ? options.enabled && manager.mode !== "disabled"
        : process.env.BROWSER_POOL_ENABLED === "true" && manager.mode !== "disabled";
    this.encryptionKey = options.encryptionKey;
    this.warmTarget = Math.max(
      0,
      options.warmTarget ??
        Number(process.env.BROWSER_POOL_WARM_SIZE ?? (manager.mode === "docker" ? 1 : 0))
    );
    this.maxSlots = Math.max(
      1,
      options.maxSlots ?? Number(process.env.BROWSER_POOL_MAX_SLOTS ?? 10)
    );
    this.reapIntervalMs = Math.max(5_000, options.reapIntervalMs ?? 30_000);
    this.onTakeoverLeaseExpired = options.onTakeoverLeaseExpired;
    this.leaderLease = options.instanceId
      ? new DistributedLeaseController(this.db, {
          leaseKey: "browser_pool_reaper",
          instanceId: options.instanceId,
          ttlMs: options.leaseTtlMs ?? 30_000,
          heartbeatMs: options.leaseHeartbeatMs ?? 5_000
        })
      : null;
  }

  setTakeoverExpiredHandler(handler: (lease: BrowserLeaseRow) => Promise<void> | void): void {
    this.onTakeoverLeaseExpired = handler;
  }

  getDecryptedSlotToken(lease: Pick<BrowserLeaseRow, "slot_token_encrypted">): string {
    return decryptSecret(lease.slot_token_encrypted, this.encryptionKey);
  }

  startBackgroundLoop(): void {
    if (!this.enabled || this.scanTimer || this.stopped) return;
    if (this.leaderLease) {
      this.leaderLease.start();
    }
    this.scanTimer = setInterval(() => {
      if (this.leaderLease && !this.leaderLease.isLeader()) return;
      void this.runMaintenanceCycle().catch(() => {});
    }, this.reapIntervalMs);
    this.scanTimer.unref?.();
  }

  async runMaintenanceCycle(): Promise<void> {
    if (this.maintenanceRunning || this.stopped) return;
    this.maintenanceRunning = true;
    try {
      await this.reapExpiredLeases().catch(() => {});
      await this.reconcileSlots().catch(() => {});
      await this.pruneOldLeaseHistory().catch(() => {});
      // 即使 warmTarget === 0 也需清理 error 槽位与过时镜像槽位，防止故障槽位永久占用 maxSlots
      const occupied = await this.getOccupiedSlotIds().catch(() => new Set<string>());
      await this.manager.pruneOutdatedIdleSlots?.(occupied).catch(() => {});
      await this.manager.ensureWarmPool(this.warmTarget, this.maxSlots, occupied).catch(() => {});
    } finally {
      this.maintenanceRunning = false;
    }
  }

  /**
   * 蓝绿排空阶段停止后台巡检并立即交出分布式 `browser_pool_reaper` Leader 租约，
   * 同时保留在途租约释放与关闭 API 可用直至进程退出。
   * @author ding.shichen
   */
  async stopBackgroundLoop(): Promise<void> {
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    await this.leaderLease?.release().catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.stopBackgroundLoop();
    await this.manager.close().catch(() => {});
  }

  private async getOccupiedSlotIds(): Promise<Set<string>> {
    const res = await this.db.query<{ slot_id: string }>(
      `SELECT slot_id
       FROM cc_browser_leases
       WHERE status IN ('acquiring', 'active', 'takeover', 'closing_takeover', 'releasing')`
    );
    return new Set(res.rows.map((r) => r.slot_id));
  }

  private async getOrgBrowserLimits(orgId: string): Promise<{
    maxBrowserSlots: number;
    idleTimeoutSec: number;
    takeoverTimeoutSec: number;
  }> {
    const res = await this.db.query<{
      max_browser_slots: number | null;
      browser_lease_idle_timeout_sec: number | null;
      browser_takeover_timeout_sec: number | null;
    }>(
      `SELECT max_browser_slots, browser_lease_idle_timeout_sec, browser_takeover_timeout_sec
       FROM cc_organizations
       WHERE id = $1`,
      [orgId]
    );
    const row = res.rows[0];
    return {
      maxBrowserSlots: Math.max(0, Number(row?.max_browser_slots ?? 5)),
      idleTimeoutSec: Math.max(30, Number(row?.browser_lease_idle_timeout_sec ?? 300)),
      takeoverTimeoutSec: Math.max(60, Number(row?.browser_takeover_timeout_sec ?? 600))
    };
  }

  async loadProfileWithVersion(
    orgId: string,
    scopeKind: BrowserLeaseScopeKind,
    scopeId: string
  ): Promise<{ storageState: BrowserStorageState; version: number } | undefined> {
    const res = await this.db.query<{ storage_state_encrypted: string; version: number }>(
      `SELECT storage_state_encrypted, version
       FROM cc_browser_profiles
       WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3`,
      [orgId, scopeKind, scopeId]
    );
    const row = res.rows[0];
    if (!row?.storage_state_encrypted) return undefined;
    try {
      const plain = decryptSecret(row.storage_state_encrypted, this.encryptionKey);
      const parsed = JSON.parse(plain) as BrowserStorageState;
      if (parsed && typeof parsed === "object") {
        return {
          storageState: {
            cookies: Array.isArray(parsed.cookies) ? parsed.cookies : [],
            origins: Array.isArray(parsed.origins) ? parsed.origins : []
          },
          version: Number(row.version ?? 1)
        };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  async loadProfile(
    orgId: string,
    scopeKind: BrowserLeaseScopeKind,
    scopeId: string
  ): Promise<BrowserStorageState | undefined> {
    const loaded = await this.loadProfileWithVersion(orgId, scopeKind, scopeId);
    return loaded?.storageState;
  }

  /**
   * 加密保存浏览器登录态，支持基于版本号的乐观并发保护：
   * - `fromTakeover: true` 无条件更新并递增 version；
   * - 普通释放（传入 `expectedBaseVersion`）仅在期间未被更高版本的接管写入覆盖时才更新。
   * @author ding.shichen
   */
  async saveProfile(input: {
    orgId: string;
    scopeKind: BrowserLeaseScopeKind;
    scopeId: string;
    ownerUserId: string;
    storageState: BrowserStorageState;
    fromTakeover?: boolean;
    expectedBaseVersion?: number;
  }): Promise<BrowserProfileSummary & { version: number; skippedDueToConflict?: boolean }> {
    const cookies = Array.isArray(input.storageState.cookies) ? input.storageState.cookies : [];
    const origins = Array.isArray(input.storageState.origins) ? input.storageState.origins : [];
    const encrypted = encryptSecret(JSON.stringify({ cookies, origins }), this.encryptionKey);
    const nowIso = new Date().toISOString();
    const id = newId("bp");

    if (!input.fromTakeover && typeof input.expectedBaseVersion === "number") {
      const res = await this.db.query<{ version: number; last_takeover_at: unknown }>(
        `INSERT INTO cc_browser_profiles (
           id, org_id, scope_kind, scope_id, owner_user_id,
           storage_state_encrypted, cookie_count, origin_count, version, last_takeover_at, updated_at, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, NULL, NOW(), NOW())
         ON CONFLICT (org_id, scope_kind, scope_id)
         DO UPDATE SET
           storage_state_encrypted = EXCLUDED.storage_state_encrypted,
           cookie_count = EXCLUDED.cookie_count,
           origin_count = EXCLUDED.origin_count,
           version = cc_browser_profiles.version + 1,
           updated_at = NOW()
         WHERE cc_browser_profiles.version = $9
         RETURNING version, last_takeover_at`,
        [
          id,
          input.orgId,
          input.scopeKind,
          input.scopeId,
          input.ownerUserId,
          encrypted,
          cookies.length,
          origins.length,
          input.expectedBaseVersion
        ]
      );
      if (res.rows.length === 0) {
        const current = await this.getProfileSummary(input.orgId, input.scopeKind, input.scopeId);
        return {
          ...current,
          version: input.expectedBaseVersion,
          skippedDueToConflict: true
        };
      }
      return {
        scopeKind: input.scopeKind,
        scopeId: input.scopeId,
        hasProfile: cookies.length > 0 || origins.length > 0,
        cookieCount: cookies.length,
        originCount: origins.length,
        lastTakeoverAt: toNullableIso(res.rows[0]!.last_takeover_at),
        updatedAt: nowIso,
        version: Number(res.rows[0]!.version)
      };
    }

    const res = await this.db.query<{ version: number; last_takeover_at: unknown }>(
      `INSERT INTO cc_browser_profiles (
         id, org_id, scope_kind, scope_id, owner_user_id,
         storage_state_encrypted, cookie_count, origin_count, version, last_takeover_at, updated_at, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, NOW(), NOW())
       ON CONFLICT (org_id, scope_kind, scope_id)
       DO UPDATE SET
         storage_state_encrypted = EXCLUDED.storage_state_encrypted,
         cookie_count = EXCLUDED.cookie_count,
         origin_count = EXCLUDED.origin_count,
         version = cc_browser_profiles.version + 1,
         last_takeover_at = COALESCE(EXCLUDED.last_takeover_at, cc_browser_profiles.last_takeover_at),
         updated_at = NOW()
       RETURNING version, last_takeover_at`,
      [
        id,
        input.orgId,
        input.scopeKind,
        input.scopeId,
        input.ownerUserId,
        encrypted,
        cookies.length,
        origins.length,
        input.fromTakeover ? nowIso : null
      ]
    );
    const savedRow = res.rows[0];
    return {
      scopeKind: input.scopeKind,
      scopeId: input.scopeId,
      hasProfile: cookies.length > 0 || origins.length > 0,
      cookieCount: cookies.length,
      originCount: origins.length,
      lastTakeoverAt: toNullableIso(savedRow?.last_takeover_at) ?? (input.fromTakeover ? nowIso : null),
      updatedAt: nowIso,
      version: Number(savedRow?.version ?? 1)
    };
  }

  async getProfileSummary(
    orgId: string,
    scopeKind: BrowserLeaseScopeKind,
    scopeId: string
  ): Promise<BrowserProfileSummary> {
    const res = await this.db.query<{
      cookie_count: number;
      origin_count: number;
      last_takeover_at: unknown;
      updated_at: unknown;
    }>(
      `SELECT cookie_count, origin_count, last_takeover_at, updated_at
       FROM cc_browser_profiles
       WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3`,
      [orgId, scopeKind, scopeId]
    );
    const row = res.rows[0];
    if (!row) {
      return {
        scopeKind,
        scopeId,
        hasProfile: false,
        cookieCount: 0,
        originCount: 0,
        lastTakeoverAt: null,
        updatedAt: null
      };
    }
    return {
      scopeKind,
      scopeId,
      hasProfile: Number(row.cookie_count) > 0 || Number(row.origin_count) > 0,
      cookieCount: Number(row.cookie_count),
      originCount: Number(row.origin_count),
      lastTakeoverAt: toNullableIso(row.last_takeover_at),
      updatedAt: toNullableIso(row.updated_at)
    };
  }

  async clearProfile(
    orgId: string,
    scopeKind: BrowserLeaseScopeKind,
    scopeId: string,
    actor: { userId: string; email?: string; sourceIp?: string }
  ): Promise<{ cleared: boolean }> {
    const res = await this.db.query(
      `DELETE FROM cc_browser_profiles
       WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3`,
      [orgId, scopeKind, scopeId]
    );
    // 同步将同作用域所有在途活跃租约标为 skip_profile_save = TRUE，杜绝已吊销登录态在租约释放时复活写回
    await this.db.query(
      `UPDATE cc_browser_leases
       SET skip_profile_save = TRUE
       WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3
         AND status IN ('acquiring', 'active', 'takeover', 'closing_takeover', 'releasing')`,
      [orgId, scopeKind, scopeId]
    );
    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "browser.profile.clear",
      targetType: "browser_profile",
      targetId: `${scopeKind}:${scopeId}`,
      result: "success",
      sourceIp: actor.sourceIp
    });
    return { cleared: (res.rowCount ?? 0) > 0 };
  }

  /**
   * 加密暂存接管预览图至租约记录（严禁写入群聊明文事件流）。
   * @author ding.shichen
   */
  async saveTakeoverScreenshot(
    leaseId: string,
    orgId: string,
    screenshotBase64: string
  ): Promise<boolean> {
    const trimmed = screenshotBase64.trim();
    if (!trimmed || trimmed.length > MAX_TAKEOVER_SCREENSHOT_CHARS) {
      return false;
    }
    const dataUrl = /^data:image\//i.test(trimmed)
      ? trimmed
      : `data:image/jpeg;base64,${trimmed}`;
    const encrypted = encryptSecret(dataUrl, this.encryptionKey);
    const res = await this.db.query(
      `UPDATE cc_browser_leases
       SET takeover_screenshot_encrypted = $3
       WHERE lease_id = $1 AND org_id = $2 AND status IN ('active', 'takeover')`,
      [leaseId, orgId, encrypted]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async getTakeoverScreenshot(leaseId: string, orgId: string): Promise<string | null> {
    const res = await this.db.query<{ takeover_screenshot_encrypted: string | null }>(
      `SELECT takeover_screenshot_encrypted
       FROM cc_browser_leases
       WHERE lease_id = $1 AND org_id = $2 AND status = 'takeover'`,
      [leaseId, orgId]
    );
    const enc = res.rows[0]?.takeover_screenshot_encrypted;
    if (!enc) return null;
    try {
      return decryptSecret(enc, this.encryptionKey);
    } catch {
      return null;
    }
  }

  /**
   * 原子化借用浏览器槽位：
   * 1) 使用 cc_organizations 行锁（FOR UPDATE）在数据库事务内强校验组织与全局并发上限（彻底消除 TOCTOU）；
   * 2) 以 `status = 'acquiring'` 配合唯一部分索引 `uq_cc_browser_leases_active_slot` 实现跨蓝绿实例槽位互斥；
   * 3) 事务提交后执行槽位 `openSession`，冲突时自动换槽重试，失败时回滚清理杜绝孤儿槽位。
   * @author ding.shichen
   */
  async acquireLease(input: {
    orgId: string;
    userId: string;
    scopeKind: BrowserLeaseScopeKind;
    scopeId: string;
    ticketId?: string;
    sessionId?: string;
    ephemeral?: boolean;
    cdpProxyBaseUrl: string;
    vncPublicBaseUrl: string;
  }): Promise<{
    leaseId: string;
    slotId: string;
    cdpWsUrl: string;
    vncUrl: string;
    channel: "vnc";
    expiresAt: string;
  }> {
    if (!this.enabled) {
      throw new HttpError(503, "BROWSER_POOL_DISABLED", "当前环境未启用独立浏览器池。");
    }

    await this.reapExpiredLeases(input.orgId).catch(() => {});

    const excludedSlotIds = new Set<string>();
    const maxAttempts = 5;
    const isEphemeral = input.ephemeral === true;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const dbOccupied = await this.getOccupiedSlotIds();
      for (const s of dbOccupied) excludedSlotIds.add(s);

      // 提前快速检查配额，避免配额已满时无谓拉起新 Docker 槽位容器
      const preLimits = await this.getOrgBrowserLimits(input.orgId);
      if (preLimits.maxBrowserSlots <= 0) {
        throw new HttpError(403, "BROWSER_POOL_FORBIDDEN", "当前组织已禁用云端浏览器槽位。");
      }
      const preActiveRes = await this.db.query<{ cnt: string | number }>(
        `SELECT COUNT(*) AS cnt
         FROM cc_browser_leases
         WHERE org_id = $1 AND status IN ('acquiring', 'active', 'takeover', 'closing_takeover')`,
        [input.orgId]
      );
      if (Number(preActiveRes.rows[0]?.cnt ?? 0) >= preLimits.maxBrowserSlots) {
        throw new HttpError(
          429,
          "ORG_BROWSER_SLOTS_EXHAUSTED",
          `组织活跃浏览器并发数已达上限（${preLimits.maxBrowserSlots}），请等待现有任务释放或提高配额。`
        );
      }

      const slot = await this.manager.allocateSlot(this.maxSlots, excludedSlotIds);
      const leaseId = newId("blease");
      const tokenEncrypted = encryptSecret(slot.token, this.encryptionKey);
      const acquiringExpiresAt = new Date(Date.now() + STALE_TRANSITION_SEC * 1000).toISOString();

      let reservedLimits: {
        maxBrowserSlots: number;
        idleTimeoutSec: number;
        takeoverTimeoutSec: number;
      };

      try {
        reservedLimits = await this.db.transaction(async (tx) => {
          // 事务级全局咨询锁，跨组织与跨蓝绿实例严格串行化全局 maxSlots 与组织配额校验
          await tx.query("SELECT pg_advisory_xact_lock(734001)");

          const orgRes = await tx.query<{
            max_browser_slots: number | null;
            browser_lease_idle_timeout_sec: number | null;
            browser_takeover_timeout_sec: number | null;
          }>(
            `SELECT max_browser_slots, browser_lease_idle_timeout_sec, browser_takeover_timeout_sec
             FROM cc_organizations
             WHERE id = $1
             FOR UPDATE`,
            [input.orgId]
          );
          const orgRow = orgRes.rows[0];
          const maxBrowserSlots = Math.max(0, Number(orgRow?.max_browser_slots ?? 5));
          const idleTimeoutSec = Math.max(
            30,
            Number(orgRow?.browser_lease_idle_timeout_sec ?? 300)
          );
          const takeoverTimeoutSec = Math.max(
            60,
            Number(orgRow?.browser_takeover_timeout_sec ?? 600)
          );

          if (maxBrowserSlots <= 0) {
            throw new HttpError(403, "BROWSER_POOL_FORBIDDEN", "当前组织已禁用云端浏览器槽位。");
          }

          const orgActiveRes = await tx.query<{ cnt: string | number }>(
            `SELECT COUNT(*) AS cnt
             FROM cc_browser_leases
             WHERE org_id = $1 AND status IN ('acquiring', 'active', 'takeover', 'closing_takeover')`,
            [input.orgId]
          );
          if (Number(orgActiveRes.rows[0]?.cnt ?? 0) >= maxBrowserSlots) {
            throw new HttpError(
              429,
              "ORG_BROWSER_SLOTS_EXHAUSTED",
              `组织活跃浏览器并发数已达上限（${maxBrowserSlots}），请等待现有任务释放或提高配额。`
            );
          }

          // 单作用域并发上限（普通会话/工作区最多 2 个槽位，防单个沙箱耗尽全组织配额）
          if (input.scopeKind !== "bot") {
            const scopeActiveRes = await tx.query<{ cnt: string | number }>(
              `SELECT COUNT(*) AS cnt
               FROM cc_browser_leases
               WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3
                 AND status IN ('acquiring', 'active', 'takeover', 'closing_takeover')`,
              [input.orgId, input.scopeKind, input.scopeId]
            );
            const scopeCap = Math.min(maxBrowserSlots, 2);
            if (Number(scopeActiveRes.rows[0]?.cnt ?? 0) >= scopeCap) {
              throw new HttpError(
                429,
                "SCOPE_BROWSER_SLOTS_EXHAUSTED",
                `当前会话活跃浏览器槽位数已达上限（${scopeCap}），请先释放已有页面。`
              );
            }
          }

          const globalActiveRes = await tx.query<{ cnt: string | number }>(
            `SELECT COUNT(*) AS cnt
             FROM cc_browser_leases
             WHERE status IN ('acquiring', 'active', 'takeover', 'closing_takeover')`
          );
          if (Number(globalActiveRes.rows[0]?.cnt ?? 0) >= this.maxSlots) {
            throw new HttpError(
              429,
              "BROWSER_POOL_EXHAUSTED",
              `全局浏览器池槽位已达上限（${this.maxSlots}），请稍后重试。`
            );
          }

          await tx.query(
            `INSERT INTO cc_browser_leases (
               lease_id, org_id, user_id, scope_kind, scope_id, ticket_id, session_id,
               slot_id, slot_container_id, slot_internal_url, slot_cdp_ws_url, slot_vnc_ws_url,
               slot_token_encrypted, status, profile_base_version, skip_profile_save,
               last_heartbeat_at, expires_at, created_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '', NULL, $11, 'acquiring', 0, $13, NOW(), $12::timestamptz, NOW())`,
            [
              leaseId,
              input.orgId,
              input.userId,
              input.scopeKind,
              input.scopeId,
              input.ticketId ?? null,
              input.sessionId ?? null,
              slot.slotId,
              slot.containerId,
              slot.internalUrl,
              tokenEncrypted,
              acquiringExpiresAt,
              isEphemeral
            ]
          );

          return { maxBrowserSlots, idleTimeoutSec, takeoverTimeoutSec };
        });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          // 另一并发请求/蓝绿实例刚占用了该槽位：加入排除集并重试下一个槽位
          excludedSlotIds.add(slot.slotId);
          continue;
        }
        // 配额满或其他错误：若本地刚标记为 leased 且尚未打开，恢复为 idle
        if (slot.status === "leased" && !slot.activeLeaseId) {
          slot.status = "idle";
        }
        throw err;
      }

      // 事务提交后在无 DB 锁状态下加载登录态并打开槽位会话（临时无痕会话跳过加载与保存）
      const loadedProfile = isEphemeral
        ? undefined
        : await this.loadProfileWithVersion(input.orgId, input.scopeKind, input.scopeId);

      let opened: OpenedSlotSession;
      try {
        opened = await this.manager.openSession(slot, {
          leaseId,
          ...(loadedProfile?.storageState ? { storageState: loadedProfile.storageState } : {})
        });
      } catch (err) {
        await this.db
          .query(
            `UPDATE cc_browser_leases
             SET status = 'expired', released_at = NOW()
             WHERE lease_id = $1 AND status = 'acquiring'`,
            [leaseId]
          )
          .catch(() => {});

        if (err instanceof SlotConflictError) {
          // 槽位物理侧仍被占用：排除该槽位并换下一个槽位重试
          excludedSlotIds.add(slot.slotId);
          continue;
        }
        await this.manager.closeSession(slot, leaseId).catch(() => {});
        throw err;
      }

      const expiresAt = new Date(Date.now() + reservedLimits.idleTimeoutSec * 1000).toISOString();
      const activated = await this.db.query(
        `UPDATE cc_browser_leases
         SET status = 'active',
             slot_cdp_ws_url = $2,
             profile_base_version = $3,
             last_heartbeat_at = NOW(),
             expires_at = $4::timestamptz
         WHERE lease_id = $1 AND status = 'acquiring'`,
        [leaseId, opened.cdpWsUrl, loadedProfile?.version ?? 0, expiresAt]
      );
      if ((activated.rowCount ?? 0) !== 1) {
        await this.manager.closeSession(slot, leaseId).catch(() => {});
        throw new HttpError(500, "BROWSER_LEASE_ACTIVATION_FAILED", "浏览器租约激活失败，请重试。");
      }

      const cdpWsBase = input.cdpProxyBaseUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
      const vncWsBase = input.vncPublicBaseUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
      return {
        leaseId,
        slotId: slot.slotId,
        cdpWsUrl: `${cdpWsBase}/internal/browser/leases/${encodeURIComponent(leaseId)}/cdp`,
        vncUrl: `${vncWsBase}/vnc/lease/${encodeURIComponent(leaseId)}`,
        channel: "vnc",
        expiresAt
      };
    }

    throw new HttpError(
      409,
      "BROWSER_SLOT_ALLOCATION_CONTENTION",
      "浏览器槽位并发分配冲突，请稍后重试。"
    );
  }

  async getLease(leaseId: string): Promise<BrowserLeaseRow | null> {
    const res = await this.db.query<BrowserLeaseRow>(
      "SELECT * FROM cc_browser_leases WHERE lease_id = $1",
      [leaseId]
    );
    return res.rows[0] ?? null;
  }

  async getActiveLeaseForScope(
    orgId: string,
    scopeKind: BrowserLeaseScopeKind,
    scopeId: string
  ): Promise<BrowserLeaseRow | null> {
    const res = await this.db.query<BrowserLeaseRow>(
      `SELECT *
       FROM cc_browser_leases
       WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3
         AND status IN ('takeover', 'active')
       ORDER BY CASE WHEN status = 'takeover' THEN 0 ELSE 1 END, last_heartbeat_at DESC, created_at DESC
       LIMIT 1`,
      [orgId, scopeKind, scopeId]
    );
    return res.rows[0] ?? null;
  }

  private buildSlotDescriptorFromLease(lease: BrowserLeaseRow): BrowserSlotDescriptor {
    return {
      slotId: lease.slot_id,
      containerId: lease.slot_container_id,
      internalUrl: lease.slot_internal_url,
      token: this.getDecryptedSlotToken(lease),
      status: lease.status === "takeover" ? "takeover" : "leased",
      activeLeaseId: lease.lease_id,
      sessionsServed: 1,
      createdAt: toIso(lease.created_at)
    };
  }

  /**
   * 租约心跳续期：
   * - 常规 `active` 态按组织 `idleTimeoutSec` 顺延；
   * - 人工接管 `takeover` 态严格受绝对截止时间 `takeover_deadline_at` 封顶，心跳绝不无限延长接管超时！
   * @author ding.shichen
   */
  async heartbeatLease(
    leaseId: string,
    inTakeover = false
  ): Promise<{ ok: boolean; expiresAt: string }> {
    const lease = await this.getLease(leaseId);
    if (!lease || (lease.status !== "active" && lease.status !== "takeover")) {
      throw new HttpError(404, "BROWSER_LEASE_NOT_FOUND", "浏览器租约不存在或已释放。");
    }

    if (lease.status === "takeover" || inTakeover) {
      const deadlineIso = toNullableIso(lease.takeover_deadline_at) ?? toIso(lease.expires_at);
      await this.db.query(
        `UPDATE cc_browser_leases
         SET last_heartbeat_at = NOW(),
             expires_at = LEAST(expires_at, $2::timestamptz)
         WHERE lease_id = $1 AND status IN ('active', 'takeover')`,
        [leaseId, deadlineIso]
      );
      return { ok: true, expiresAt: deadlineIso };
    }

    const limits = await this.getOrgBrowserLimits(lease.org_id);
    const nextExpires = new Date(Date.now() + limits.idleTimeoutSec * 1000).toISOString();
    await this.db.query(
      `UPDATE cc_browser_leases
       SET last_heartbeat_at = NOW(),
           expires_at = GREATEST(expires_at, $2::timestamptz)
       WHERE lease_id = $1 AND status = 'active'`,
      [leaseId, nextExpires]
    );
    return { ok: true, expiresAt: nextExpires };
  }

  async openTakeover(input: {
    leaseId: string;
    reason: "captcha" | "login" | "mfa" | "manual";
    url: string;
    attentionId?: string;
    vncPublicBaseUrl: string;
  }): Promise<{
    leaseId: string;
    vncUrl: string;
    channel: "vnc";
    expiresAt: string;
  }> {
    const lease = await this.getLease(input.leaseId);
    if (!lease || (lease.status !== "active" && lease.status !== "takeover")) {
      throw new HttpError(404, "BROWSER_LEASE_NOT_FOUND", "浏览器租约不存在或已失效。");
    }
    const limits = await this.getOrgBrowserLimits(lease.org_id);
    const slot = this.buildSlotDescriptorFromLease(lease);
    const opened = await this.manager.openTakeover(slot, lease.lease_id);
    const proposedDeadlineIso = new Date(Date.now() + limits.takeoverTimeoutSec * 1000).toISOString();
    // 若租约本已处于 takeover 态，保留原 takeover_deadline_at，禁止通过重复调用 openTakeover 无限顺延绝对超时
    const effectiveDeadlineIso =
      lease.status === "takeover" && lease.takeover_deadline_at
        ? toIso(lease.takeover_deadline_at)
        : proposedDeadlineIso;

    const upd = await this.db.query<{ takeover_deadline_at: unknown }>(
      `UPDATE cc_browser_leases
       SET status = 'takeover',
           slot_vnc_ws_url = $2,
           takeover_reason = $3,
           takeover_url = $4,
           takeover_attention_id = COALESCE($5, takeover_attention_id),
           takeover_deadline_at = COALESCE(takeover_deadline_at, $6::timestamptz),
           last_heartbeat_at = NOW(),
           expires_at = COALESCE(takeover_deadline_at, $6::timestamptz)
       WHERE lease_id = $1 AND status IN ('active', 'takeover')
       RETURNING takeover_deadline_at`,
      [
        lease.lease_id,
        opened.vncWsUrl,
        input.reason,
        input.url,
        input.attentionId ?? null,
        effectiveDeadlineIso
      ]
    );
    if (upd.rows.length === 0) {
      await this.manager.closeTakeover(slot, lease.lease_id).catch(() => {});
      throw new HttpError(409, "BROWSER_LEASE_RELEASED", "浏览器租约已在开启接管期间被释放或回收。");
    }
    const finalDeadlineIso = toIso(upd.rows[0]!.takeover_deadline_at ?? effectiveDeadlineIso);
    await this.audit.record({
      orgId: lease.org_id,
      actorUserId: lease.user_id,
      action: "browser.takeover.open",
      targetType: "browser_lease",
      targetId: lease.lease_id,
      result: "success",
      detail: {
        scopeKind: lease.scope_kind,
        scopeId: lease.scope_id,
        reason: input.reason,
        ticketId: lease.ticket_id,
        deadlineAt: finalDeadlineIso
      }
    });
    const vncWsBase = input.vncPublicBaseUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
    return {
      leaseId: lease.lease_id,
      vncUrl: `${vncWsBase}/vnc/lease/${encodeURIComponent(lease.lease_id)}`,
      channel: "vnc",
      expiresAt: finalDeadlineIso
    };
  }

  /**
   * 原子抢占式关闭人工接管（与 releaseLease 物理互斥）：
   * - 在短事务内将 `takeover` 抢占为 `closing_takeover`（写入 `transition_started_at`），防止超时 Reaper 并发竞态；
   * - `resumed` 强制递增版本保存最新登录态（若 skip_profile_save 为 false），同步清空 `takeover_attention_id`；
   * - `aborted` 置 `skip_profile_save = TRUE`，防止后续 release 把未完成接管的脏状态写回覆盖有效登录态。
   * @author ding.shichen
   */
  async closeTakeover(input: {
    leaseId: string;
    resolution: "resumed" | "aborted";
    actorUserId?: string;
    actorEmail?: string;
    sourceIp?: string;
  }): Promise<{ ok: boolean; profileSaved: boolean; alreadyClosed?: boolean }> {
    const claimed = await this.db.transaction(async (tx) => {
      const res = await tx.query<BrowserLeaseRow>(
        `SELECT * FROM cc_browser_leases WHERE lease_id = $1 FOR UPDATE`,
        [input.leaseId]
      );
      const row = res.rows[0];
      if (!row) {
        return { kind: "gone" as const };
      }
      if (row.status === "active") {
        return { kind: "already_closed" as const };
      }
      if (row.status !== "takeover") {
        return { kind: "gone" as const };
      }
      await tx.query(
        `UPDATE cc_browser_leases
         SET status = 'closing_takeover',
             transition_started_at = NOW()
         WHERE lease_id = $1 AND status = 'takeover'`,
        [row.lease_id]
      );
      return { kind: "claimed" as const, lease: row };
    });

    if (claimed.kind === "gone") {
      return { ok: false, profileSaved: false };
    }
    if (claimed.kind === "already_closed") {
      return { ok: true, profileSaved: false, alreadyClosed: true };
    }

    const lease = claimed.lease;
    const limits = await this.getOrgBrowserLimits(lease.org_id);
    const slot = this.buildSlotDescriptorFromLease(lease);

    let closed: ClosedSlotTakeover;
    try {
      closed = await this.manager.closeTakeover(slot, lease.lease_id);
    } catch {
      if (input.resolution === "resumed") {
        // 槽位关闭 VNC 失败时回滚回 takeover 态并返回失败，避免谎称成功且 VNC 仍残留开启
        await this.db
          .query(
            `UPDATE cc_browser_leases
             SET status = 'takeover', transition_started_at = NULL
             WHERE lease_id = $1 AND status = 'closing_takeover'`,
            [lease.lease_id]
          )
          .catch(() => {});
        return { ok: false, profileSaved: false };
      }
      closed = { leaseId: lease.lease_id, vncActive: false, storageState: undefined };
    }

    let profileSaved = false;
    let nextBaseVersion = Number(lease.profile_base_version ?? 0);
    if (input.resolution === "resumed" && !lease.skip_profile_save && closed.storageState) {
      const saved = await this.saveProfile({
        orgId: lease.org_id,
        scopeKind: lease.scope_kind,
        scopeId: lease.scope_id,
        ownerUserId: lease.user_id,
        storageState: closed.storageState,
        fromTakeover: true
      });
      nextBaseVersion = saved.version;
      profileSaved = true;
    }

    const skipProfileSave = lease.skip_profile_save || input.resolution === "aborted";
    const nextExpires = new Date(Date.now() + limits.idleTimeoutSec * 1000).toISOString();
    const finalized = await this.db.query(
      `UPDATE cc_browser_leases
       SET status = 'active',
           slot_vnc_ws_url = NULL,
           takeover_reason = NULL,
           takeover_url = NULL,
           takeover_attention_id = NULL,
           takeover_deadline_at = NULL,
           takeover_screenshot_encrypted = NULL,
           transition_started_at = NULL,
           profile_base_version = $2,
           skip_profile_save = $3,
           last_heartbeat_at = NOW(),
           expires_at = $4::timestamptz
       WHERE lease_id = $1 AND status = 'closing_takeover'`,
      [lease.lease_id, nextBaseVersion, skipProfileSave, nextExpires]
    );
    if ((finalized.rowCount ?? 0) !== 1) {
      return { ok: false, profileSaved: false };
    }

    await this.audit.record({
      orgId: lease.org_id,
      actorUserId: input.actorUserId ?? lease.user_id,
      actorEmail: input.actorEmail,
      action: "browser.takeover.close",
      targetType: "browser_lease",
      targetId: lease.lease_id,
      result: "success",
      sourceIp: input.sourceIp,
      detail: {
        resolution: input.resolution,
        profileSaved,
        scopeKind: lease.scope_kind,
        scopeId: lease.scope_id
      }
    });
    return { ok: true, profileSaved };
  }

  /**
   * 原子抢占式释放租约（与 closeTakeover 物理互斥，杜绝并发双释、卡死误杀与脏状态写回）：
   * - 抢占时写入 `transition_started_at = NOW()`，避免 60s 默认心跳误触发卡死回收；
   * - 只要抢占前原状态为 `takeover`（接管未通过 `closeTakeover("resumed")` 正常完成），一律禁止写回 Profile，
   *   并无论 `reason` 为何一律回调 `onTakeoverLeaseExpired` 清理接管卡片与唤醒沙箱 Worker。
   * @author ding.shichen
   */
  async releaseLease(
    leaseId: string,
    reason: "released" | "expired" = "released"
  ): Promise<{ released: boolean; wasTakeover?: boolean }> {
    const claimed = await this.db.transaction(async (tx) => {
      const res = await tx.query<BrowserLeaseRow>(
        `SELECT * FROM cc_browser_leases WHERE lease_id = $1 FOR UPDATE`,
        [leaseId]
      );
      const row = res.rows[0];
      if (!row || (row.status !== "acquiring" && row.status !== "active" && row.status !== "takeover")) {
        return null;
      }
      const wasTakeover = row.status === "takeover";
      await tx.query(
        `UPDATE cc_browser_leases
         SET status = 'releasing',
             transition_started_at = NOW()
         WHERE lease_id = $1`,
        [row.lease_id]
      );
      return { lease: row, wasTakeover };
    });

    if (!claimed) {
      return { released: false };
    }

    const { lease, wasTakeover } = claimed;
    const slot = this.buildSlotDescriptorFromLease(lease);
    let closed: ClosedSlotSession | null = null;
    try {
      closed = await this.manager.closeSession(slot, leaseId);
    } catch {
      // closeSession 失败时槽位可能残留未清理页面或 VNC 连接，必须主动销毁故障槽位再释放 DB 租约，严禁放行脏槽位 (@author ding.shichen)
      await this.manager.destroySlot(slot.slotId).catch(() => {});
    }

    // 未完成人工接管（原状态仍为 takeover）或已标记 skip_profile_save 时，严禁回写未完成的脏 storageState
    if (!lease.skip_profile_save && !wasTakeover && closed?.storageState) {
      const hasData =
        (closed.storageState.cookies?.length ?? 0) > 0 ||
        (closed.storageState.origins?.length ?? 0) > 0;
      if (hasData) {
        await this.saveProfile({
          orgId: lease.org_id,
          scopeKind: lease.scope_kind,
          scopeId: lease.scope_id,
          ownerUserId: lease.user_id,
          storageState: closed.storageState,
          expectedBaseVersion: Number(lease.profile_base_version ?? 0)
        }).catch(() => {});
      }
    }

    await this.db.query(
      `UPDATE cc_browser_leases
       SET status = $2,
           slot_vnc_ws_url = NULL,
           takeover_reason = NULL,
           takeover_url = NULL,
           takeover_attention_id = NULL,
           takeover_deadline_at = NULL,
           takeover_screenshot_encrypted = NULL,
           transition_started_at = NULL,
           released_at = NOW()
       WHERE lease_id = $1 AND status = 'releasing'`,
      [leaseId, reason]
    );

    if (wasTakeover && this.onTakeoverLeaseExpired) {
      await Promise.resolve(this.onTakeoverLeaseExpired(lease)).catch(() => {});
    }

    return { released: true, wasTakeover };
  }

  /**
   * 回收已过期的 active/takeover 租约以及卡死超过 60 秒的 acquiring/releasing/closing_takeover 僵尸记录。
   * 过渡态卡死严格基于 `transition_started_at` 判定，彻底避免误杀正在正常导出登录态的释放流程。
   * @author ding.shichen
   */
  async reapExpiredLeases(orgId?: string): Promise<number> {
    const expiredRes = orgId
      ? await this.db.query<{ lease_id: string }>(
          `SELECT lease_id
           FROM cc_browser_leases
           WHERE org_id = $1
             AND (
               (status IN ('active', 'takeover') AND expires_at < NOW())
               OR (status = 'acquiring' AND created_at < NOW() - INTERVAL '60 seconds')
             )`,
          [orgId]
        )
      : await this.db.query<{ lease_id: string }>(
          `SELECT lease_id
           FROM cc_browser_leases
           WHERE (status IN ('active', 'takeover') AND expires_at < NOW())
              OR (status = 'acquiring' AND created_at < NOW() - INTERVAL '60 seconds')`
        );

    let count = 0;
    for (const row of expiredRes.rows) {
      const out = await this.releaseLease(row.lease_id, "expired").catch(() => ({
        released: false
      }));
      if (out.released) count += 1;
    }

    // 兜底回收真正卡死在 releasing / closing_takeover 超过 60 秒的僵尸租约（强毁故障槽位并标记 expired）
    const stuckRes = orgId
      ? await this.db.query<BrowserLeaseRow>(
          `SELECT *
           FROM cc_browser_leases
           WHERE org_id = $1
             AND status IN ('releasing', 'closing_takeover')
             AND COALESCE(transition_started_at, created_at) < NOW() - INTERVAL '60 seconds'`,
          [orgId]
        )
      : await this.db.query<BrowserLeaseRow>(
          `SELECT *
           FROM cc_browser_leases
           WHERE status IN ('releasing', 'closing_takeover')
             AND COALESCE(transition_started_at, created_at) < NOW() - INTERVAL '60 seconds'`
        );
    for (const stuck of stuckRes.rows) {
      await this.manager.destroySlot(stuck.slot_id).catch(() => {});
      const updated = await this.db
        .query(
          `UPDATE cc_browser_leases
           SET status = 'expired',
               slot_vnc_ws_url = NULL,
               takeover_reason = NULL,
               takeover_url = NULL,
               takeover_attention_id = NULL,
               takeover_deadline_at = NULL,
               takeover_screenshot_encrypted = NULL,
               transition_started_at = NULL,
               released_at = NOW()
           WHERE lease_id = $1 AND status IN ('releasing', 'closing_takeover')`,
          [stuck.lease_id]
        )
        .catch(() => ({ rowCount: 0 }));
      if (
        (updated.rowCount ?? 0) > 0 &&
        (stuck.status === "closing_takeover" ||
          Boolean(stuck.slot_vnc_ws_url) ||
          Boolean(stuck.takeover_reason)) &&
        this.onTakeoverLeaseExpired
      ) {
        await Promise.resolve(this.onTakeoverLeaseExpired(stuck)).catch(() => {});
      }
      count += 1;
    }

    return count;
  }

  /**
   * 双向对账底层槽位与数据库活跃租约：
   * 1) 先拉取槽位再查数据库全部非终态租约（含 acquiring/closing_takeover/releasing），彻底避免误杀刚建好或正在释放的会话；
   * 2) 槽位孤儿会话按精确 leaseId 关闭（不使用 force 盲关），listSlots 失败时跳过本轮对账绝不误判全部活跃租约死亡；
   * 3) 失联或连续多次探测失败标 error 的槽位经由 releaseLease('expired') 统一收尾与清理接管卡片。
   * @author ding.shichen
   */
  async reconcileSlots(): Promise<{ orphansCleaned: number; deadLeasesExpired: number }> {
    let slots: BrowserSlotDescriptor[];
    try {
      slots = await this.manager.listSlots();
    } catch {
      return { orphansCleaned: 0, deadLeasesExpired: 0 };
    }

    const occupiedLeasesRes = await this.db.query<BrowserLeaseRow>(
      `SELECT *
       FROM cc_browser_leases
       WHERE status IN ('acquiring', 'active', 'takeover', 'closing_takeover', 'releasing')`
    );

    const slotById = new Map(slots.map((s) => [s.slotId, s]));
    const occupiedLeaseById = new Map(occupiedLeasesRes.rows.map((r) => [r.lease_id, r]));

    let orphansCleaned = 0;
    for (const slot of slots) {
      if ((slot.status === "leased" || slot.status === "takeover") && slot.activeLeaseId) {
        if (!occupiedLeaseById.has(slot.activeLeaseId)) {
          await this.manager
            .closeSession(slot, slot.activeLeaseId)
            .catch((err) => {
              // 仅在非 409 leaseId mismatch（槽位已切到新租约）时兜底销毁故障槽位
              if (!(err instanceof SlotConflictError)) {
                return this.manager.destroySlot(slot.slotId);
              }
              return false;
            });
          orphansCleaned += 1;
        }
      }
    }

    let deadLeasesExpired = 0;
    for (const lease of occupiedLeasesRes.rows) {
      if (lease.status !== "active" && lease.status !== "takeover") continue;
      const slot = slotById.get(lease.slot_id);
      if (!slot || slot.status === "error") {
        const out = await this.releaseLease(lease.lease_id, "expired").catch(() => ({
          released: false
        }));
        if (out.released) {
          deadLeasesExpired += 1;
        }
      }
    }

    return { orphansCleaned, deadLeasesExpired };
  }

  /**
   * 释放指定用户在该组织下所有活跃浏览器租约（用户被禁用时联动调用）。
   * @author ding.shichen
   */
  async releaseLeasesByUser(orgId: string, userId: string): Promise<number> {
    const res = await this.db.query<{ lease_id: string }>(
      `SELECT lease_id
       FROM cc_browser_leases
       WHERE org_id = $1 AND user_id = $2 AND status IN ('acquiring', 'active', 'takeover')`,
      [orgId, userId]
    );
    let releasedCount = 0;
    for (const row of res.rows) {
      const out = await this.releaseLease(row.lease_id, "released").catch(() => ({
        released: false
      }));
      if (out.released) releasedCount += 1;
    }
    return releasedCount;
  }

  /**
   * 释放指定作用域下全部活跃浏览器租约，可选同步清除持久化加密登录态（停用/删除 Bot、销毁会话/无痕会话时联动调用）。
   * @author ding.shichen
   */
  async releaseLeasesByScope(
    orgId: string,
    scopeKind: BrowserLeaseScopeKind,
    scopeId: string,
    options?: { purgeProfile?: boolean }
  ): Promise<number> {
    if (options?.purgeProfile) {
      await this.db.query(
        `UPDATE cc_browser_leases
         SET skip_profile_save = TRUE
         WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3
           AND status IN ('acquiring', 'active', 'takeover', 'closing_takeover', 'releasing')`,
        [orgId, scopeKind, scopeId]
      );
      await this.db.query(
        `DELETE FROM cc_browser_profiles
         WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3`,
        [orgId, scopeKind, scopeId]
      );
    }
    const res = await this.db.query<{ lease_id: string }>(
      `SELECT lease_id
       FROM cc_browser_leases
       WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3
         AND status IN ('acquiring', 'active', 'takeover')`,
      [orgId, scopeKind, scopeId]
    );
    let releasedCount = 0;
    for (const row of res.rows) {
      const out = await this.releaseLease(row.lease_id, "released").catch(() => ({
        released: false
      }));
      if (out.released) releasedCount += 1;
    }
    return releasedCount;
  }

  /**
   * 查询指定聊天会话下处于活跃人工接管中的 Bot 浏览器租约（供刷新/切换会话重拉详情还原接管卡片）。
   * @author ding.shichen
   */
  async listActiveBotTakeoverLeasesForSession(sessionId: string): Promise<BrowserLeaseRow[]> {
    const res = await this.db.query<BrowserLeaseRow>(
      `SELECT *
       FROM cc_browser_leases
       WHERE session_id = $1
         AND scope_kind = 'bot'
         AND status = 'takeover'
         AND slot_vnc_ws_url IS NOT NULL
         AND expires_at > NOW()
       ORDER BY created_at DESC`,
      [sessionId]
    );
    return res.rows;
  }

  async pruneOldLeaseHistory(): Promise<number> {
    const res = await this.db.query(
      `DELETE FROM cc_browser_leases
       WHERE status IN ('released', 'expired')
         AND released_at < NOW() - ($1::int * INTERVAL '1 day')`,
      [LEASE_HISTORY_RETENTION_DAYS]
    );
    return res.rowCount ?? 0;
  }

  /**
   * 强制回收槽位（严格区分租户权限并消除跨租户销毁 TOCTOU）：
   * - `org_admin` 仅允许释放并回收**当前确实被本组织活跃租约占用**的槽位，严禁销毁全局空闲槽位或其他组织的槽位；
   * - 在释放期间保持 `releasing` 占位（持有唯一部分索引 `uq_cc_browser_leases_active_slot`）直至 `destroySlot` 完成，
   *   彻底防止释放与销毁窗口内被其他组织新租约分配后误删他租户容器；
   * - 被强收的接管中租约绝不回写脏 Profile，且同步回调 `onTakeoverLeaseExpired` 清理卡片与中止 Worker。
   * @author ding.shichen
   */
  async forceReleaseSlot(
    orgId: string,
    slotId: string,
    actor: { userId: string; email?: string; sourceIp?: string; isPlatformAdmin?: boolean }
  ): Promise<{ released: boolean; destroyed: boolean }> {
    const claimed = await this.db.transaction(async (tx) => {
      const allLeasesRes = await tx.query<BrowserLeaseRow>(
        `SELECT *
         FROM cc_browser_leases
         WHERE slot_id = $1
           AND status IN ('acquiring', 'active', 'takeover', 'closing_takeover', 'releasing')
         FOR UPDATE`,
        [slotId]
      );

      const ownLeases = allLeasesRes.rows.filter((r) => r.org_id === orgId);
      const foreignLeases = allLeasesRes.rows.filter((r) => r.org_id !== orgId);

      if (!actor.isPlatformAdmin && (foreignLeases.length > 0 || ownLeases.length === 0)) {
        return {
          denied: true as const,
          reason: foreignLeases.length > 0 ? "slot_owned_by_other_org" : "slot_not_leased_by_org"
        };
      }

      const targets = actor.isPlatformAdmin ? allLeasesRes.rows : ownLeases;
      const marked: Array<{ lease: BrowserLeaseRow; wasTakeover: boolean }> = [];
      for (const row of targets) {
        const wasTakeover = row.status === "takeover" || row.status === "closing_takeover";
        await tx.query(
          `UPDATE cc_browser_leases
           SET status = 'releasing',
               skip_profile_save = CASE WHEN $2 THEN TRUE ELSE skip_profile_save END,
               transition_started_at = NOW()
           WHERE lease_id = $1`,
          [row.lease_id, wasTakeover]
        );
        marked.push({ lease: row, wasTakeover });
      }
      return { denied: false as const, marked };
    });

    if (claimed.denied) {
      await this.audit.record({
        orgId,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        action: "browser.slot.force_release",
        targetType: "browser_slot",
        targetId: slotId,
        result: "denied",
        sourceIp: actor.sourceIp,
        detail: { reason: claimed.reason }
      });
      throw new HttpError(
        403,
        "BROWSER_SLOT_FORBIDDEN",
        "仅允许回收当前归属本组织活跃租约占用的浏览器槽位。"
      );
    }

    // 在仍持有 releasing 唯一占位的情况下关闭会话并销毁槽位容器，彻底防止跨租户复用 TOCTOU
    for (const item of claimed.marked) {
      const slot = this.buildSlotDescriptorFromLease(item.lease);
      await this.manager.closeSession(slot, item.lease.lease_id).catch(() => {});
    }
    const destroyed = await this.manager.destroySlot(slotId);

    let released = false;
    const affectedOrgIds = new Set<string>();
    for (const item of claimed.marked) {
      affectedOrgIds.add(item.lease.org_id);
      const upd = await this.db.query(
        `UPDATE cc_browser_leases
         SET status = 'released',
             slot_vnc_ws_url = NULL,
             takeover_reason = NULL,
             takeover_url = NULL,
             takeover_attention_id = NULL,
             takeover_deadline_at = NULL,
             takeover_screenshot_encrypted = NULL,
             transition_started_at = NULL,
             released_at = NOW()
         WHERE lease_id = $1 AND status = 'releasing'`,
        [item.lease.lease_id]
      );
      if ((upd.rowCount ?? 0) > 0) {
        released = true;
      }
      if (item.wasTakeover && this.onTakeoverLeaseExpired) {
        await Promise.resolve(this.onTakeoverLeaseExpired(item.lease)).catch(() => {});
      }
    }

    await this.audit.record({
      orgId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: "browser.slot.force_release",
      targetType: "browser_slot",
      targetId: slotId,
      result: "success",
      sourceIp: actor.sourceIp,
      detail: {
        released,
        destroyed,
        isPlatformAdmin: Boolean(actor.isPlatformAdmin),
        affectedOrgIds: [...affectedOrgIds]
      }
    });
    // 若平台管理员跨组织回收了他组织的槽位，同时向被影响组织补记审计记录便于租户审计追溯
    if (actor.isPlatformAdmin) {
      for (const targetOrgId of affectedOrgIds) {
        if (targetOrgId === orgId) continue;
        await this.audit
          .record({
            orgId: targetOrgId,
            actorUserId: actor.userId,
            actorEmail: actor.email,
            action: "browser.slot.force_release",
            targetType: "browser_slot",
            targetId: slotId,
            result: "success",
            sourceIp: actor.sourceIp,
            detail: { released, destroyed, byPlatformAdminOrgId: orgId }
          })
          .catch(() => {});
      }
    }
    return { released, destroyed };
  }

  async getStatusSummary(
    orgId: string,
    options?: { isPlatformAdmin?: boolean }
  ): Promise<BrowserPoolStatusSummary> {
    const isPlatformAdmin = options?.isPlatformAdmin === true;
    const [limits, slots, activeLeasesRes] = await Promise.all([
      this.getOrgBrowserLimits(orgId),
      this.manager.listSlots().catch(() => [] as BrowserSlotDescriptor[]),
      this.db.query<BrowserLeaseRow>(
        `SELECT *
         FROM cc_browser_leases
         WHERE status IN ('acquiring', 'active', 'takeover', 'closing_takeover', 'releasing')
         ORDER BY created_at DESC`
      )
    ]);

    const leaseBySlot = new Map<string, BrowserLeaseRow>();
    for (const row of activeLeasesRes.rows) {
      leaseBySlot.set(row.slot_id, row);
    }

    const mappedSlots: BrowserPoolSlotSummary[] = [];
    for (const slot of slots) {
      const lease = leaseBySlot.get(slot.slotId);
      if (!isPlatformAdmin) {
        // 普通组织管理员/审计员仅可见本组织活跃租约占用的槽位，不暴露全局暖池槽位 ID、宿主机容器 ID 或他租户槽位
        if (!lease || lease.org_id !== orgId) {
          continue;
        }
      }
      const status: BrowserPoolSlotSummary["status"] = lease
        ? lease.status === "takeover"
          ? "takeover"
          : lease.status === "releasing"
            ? "draining"
            : "leased"
        : slot.status;
      mappedSlots.push({
        slotId: slot.slotId,
        containerId: isPlatformAdmin ? slot.containerId : "",
        status,
        image: isPlatformAdmin ? slot.image : undefined,
        imageId: isPlatformAdmin ? (slot.imageId ?? null) : null,
        leaseId: lease?.lease_id ?? null,
        orgId: lease?.org_id ?? null,
        userId: lease?.user_id ?? null,
        scopeKind: lease?.scope_kind ?? null,
        scopeId: lease?.scope_id ?? null,
        ticketId: lease?.ticket_id ?? null,
        takeoverActive: status === "takeover",
        takeoverReason: lease?.takeover_reason ?? null,
        takeoverUrl: lease?.takeover_url ?? null,
        sessionsServed: slot.sessionsServed,
        rssBytes: isPlatformAdmin ? slot.rssBytes : undefined,
        createdAt: slot.createdAt,
        lastUsedAt: slot.lastUsedAt ?? null,
        expiresAt: lease ? toNullableIso(lease.expires_at) : null
      });
    }

    const idleSlots = mappedSlots.filter((s) => s.status === "idle").length;
    const leasedSlots = mappedSlots.filter((s) => s.status === "leased").length;
    const takeoverSlots = mappedSlots.filter((s) => s.status === "takeover").length;
    const errorSlots = mappedSlots.filter((s) => s.status === "error").length;

    return {
      enabled: this.enabled,
      mode: this.manager.mode,
      targetImage: isPlatformAdmin ? this.manager.targetImage : undefined,
      warmTarget: this.warmTarget,
      maxSlots: this.maxSlots,
      orgMaxSlots: limits.maxBrowserSlots,
      totalSlots: mappedSlots.length,
      idleSlots,
      leasedSlots,
      takeoverSlots,
      errorSlots,
      slots: mappedSlots
    };
  }
}
