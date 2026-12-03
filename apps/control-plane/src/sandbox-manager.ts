import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Docker from "dockerode";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer, type HarnessServerInstance } from "@tracking-harness/harness-server";

export interface SandboxResourceLimits {
  memoryBytes?: number;
  nanoCpus?: number;
  pidsLimit?: number;
}

export interface EnsureSandboxOptions {
  image?: string;
  internalToken?: string;
  limits?: SandboxResourceLimits;
  enableDesktop?: boolean;
}

export interface SandboxEndpointInfo {
  sandboxId: string;
  workspaceId: string;
  userId: string;
  status: "running" | "stopped" | "error";
  image?: string;
  serverUrl: string;
  vncWsUrl: string;
  /** 内部鉴权令牌（仅限 control-plane 与对应沙箱内网通信，不返回给前端）。 */
  internalToken?: string;
  createdAt: string;
}

export interface ISandboxLifecycleManager {
  ensureSandbox(
    userId: string,
    workspaceId: string,
    options?: EnsureSandboxOptions
  ): Promise<SandboxEndpointInfo>;
  stopSandbox(workspaceId: string): Promise<boolean>;
  restartSandbox?(
    userId: string,
    workspaceId: string,
    options?: EnsureSandboxOptions
  ): Promise<SandboxEndpointInfo>;
  removeSandbox?(workspaceId: string, purgeVolumes?: boolean): Promise<boolean>;
  listSandboxes(): Promise<SandboxEndpointInfo[]>;
  getSandbox(workspaceId: string): Promise<SandboxEndpointInfo | null>;
  close(): Promise<void>;
}

export interface DockerSandboxOptions {
  image?: string;
  networkName?: string;
  dockerSocketPath?: string;
  defaultLimits?: SandboxResourceLimits;
}

/**
 * 通过 Docker Engine API 管理每个工作区的持久化容器沙箱，
 * 仅挂载独立持久化卷（/workspace 与 /data/harness.db），
 * 不暴露宿主机端口、不注入任何中心 PG/Redis/模型密钥凭据，并强制内网 Token 鉴权。
 * @author ding.shichen
 */
export class DockerSandboxLifecycleManager implements ISandboxLifecycleManager {
  private readonly docker: Docker;
  private readonly image: string;
  private readonly networkName: string;
  private readonly defaultLimits: Required<SandboxResourceLimits>;
  private readonly tokenByWorkspace = new Map<string, string>();

  constructor(options: DockerSandboxOptions = {}) {
    this.docker = new Docker(
      options.dockerSocketPath ? { socketPath: options.dockerSocketPath } : undefined
    );
    this.image = options.image ?? process.env.SANDBOX_IMAGE ?? "tracking-harness/sandbox:latest";
    this.networkName =
      options.networkName ?? process.env.SANDBOX_DOCKER_NETWORK ?? "th_sandbox_internal";
    this.defaultLimits = {
      memoryBytes:
        options.defaultLimits?.memoryBytes ??
        Number(process.env.SANDBOX_MEMORY_BYTES ?? 2 * 1024 * 1024 * 1024),
      nanoCpus:
        options.defaultLimits?.nanoCpus ??
        Number(process.env.SANDBOX_NANO_CPUS ?? 2_000_000_000),
      pidsLimit:
        options.defaultLimits?.pidsLimit ??
        Number(process.env.SANDBOX_PIDS_LIMIT ?? 512)
    };
  }

  private containerName(workspaceId: string): string {
    const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return `th-sandbox-${safe}`;
  }

  private resolveEndpoints(
    inspect: Docker.ContainerInspectInfo,
    name: string
  ): { serverUrl: string; vncWsUrl: string } {
    if (process.env.SANDBOX_DOCKER_ADDRESS_MODE === "dns") {
      return {
        serverUrl: `http://${name}:14310`,
        vncWsUrl: `ws://${name}:6080`
      };
    }
    const netIp =
      inspect.NetworkSettings.Networks?.[this.networkName]?.IPAddress ||
      inspect.NetworkSettings.IPAddress;
    const host = netIp || name;
    return {
      serverUrl: `http://${host}:14310`,
      vncWsUrl: `ws://${host}:6080`
    };
  }

  async ensureSandbox(
    userId: string,
    workspaceId: string,
    options: EnsureSandboxOptions = {}
  ): Promise<SandboxEndpointInfo> {
    const name = this.containerName(workspaceId);
    const existingList = await this.docker.listContainers({
      all: true,
      filters: { name: [name] }
    });
    const match = existingList.find((c) => c.Names.includes(`/${name}`));

    const targetImage = options.image?.trim() || this.image;
    let internalToken =
      options.internalToken?.trim() ||
      this.tokenByWorkspace.get(workspaceId) ||
      crypto.randomBytes(32).toString("hex");
    this.tokenByWorkspace.set(workspaceId, internalToken);

    let container: Docker.Container;
    const enableDesktop = options.enableDesktop !== false;
    if (!match) {
      const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const limits = {
        memoryBytes: options.limits?.memoryBytes ?? this.defaultLimits.memoryBytes,
        nanoCpus: options.limits?.nanoCpus ?? this.defaultLimits.nanoCpus,
        pidsLimit: options.limits?.pidsLimit ?? this.defaultLimits.pidsLimit
      };
      const containerEnv = [
        `SANDBOX_ID=${name}`,
        `HARNESS_DRIVER_MODE=sandbox`,
        `HARNESS_SERVER_HOST=0.0.0.0`,
        `HARNESS_SERVER_PORT=14310`,
        `SANDBOX_WORKSPACE_DIR=/workspace`,
        `SANDBOX_DATA_DIR=/data`,
        `SANDBOX_DB_PATH=/data/harness.db`,
        `HARNESS_INTERNAL_TOKEN=${internalToken}`,
        `SANDBOX_ENABLE_DESKTOP=${enableDesktop ? "true" : "false"}`,
        ...(enableDesktop ? ["DISPLAY=:99"] : [])
      ];
      container = await this.docker.createContainer({
        name,
        Image: targetImage,
        Env: containerEnv,
        Labels: {
          "th.managed": "true",
          "th.userId": userId,
          "th.workspaceId": workspaceId
        },
        ExposedPorts: enableDesktop
          ? {
              "14310/tcp": {},
              "6080/tcp": {}
            }
          : {
              "14310/tcp": {}
            },
        HostConfig: {
          NetworkMode: this.networkName,
          Binds: [`th_ws_${safe}:/workspace`, `th_data_${safe}:/data`],
          Memory: limits.memoryBytes,
          NanoCpus: limits.nanoCpus,
          PidsLimit: limits.pidsLimit,
          RestartPolicy: { Name: "unless-stopped" }
        }
      });
      await container.start();
    } else {
      container = this.docker.getContainer(match.Id);
      if (match.State !== "running") {
        await container.start();
      }
      const preInspect = await container.inspect();
      const envToken = preInspect.Config?.Env?.find((e) =>
        e.startsWith("HARNESS_INTERNAL_TOKEN=")
      )?.slice("HARNESS_INTERNAL_TOKEN=".length);
      if (envToken) {
        internalToken = envToken;
        this.tokenByWorkspace.set(workspaceId, envToken);
      }
    }

    const inspect = await container.inspect();
    const { serverUrl, vncWsUrl } = this.resolveEndpoints(inspect, name);
    await waitForHealth(serverUrl, 15_000);

    return {
      sandboxId: name,
      workspaceId,
      userId,
      status: "running",
      image: inspect.Config?.Image || targetImage,
      serverUrl,
      vncWsUrl: enableDesktop ? vncWsUrl : "",
      internalToken,
      createdAt: inspect.Created
    };
  }

  async stopSandbox(workspaceId: string): Promise<boolean> {
    const name = this.containerName(workspaceId);
    const list = await this.docker.listContainers({ all: true, filters: { name: [name] } });
    const match = list.find((c) => c.Names.includes(`/${name}`));
    if (!match) return false;
    const container = this.docker.getContainer(match.Id);
    if (match.State === "running") {
      await container.stop();
    }
    return true;
  }

  async restartSandbox(
    userId: string,
    workspaceId: string,
    options: EnsureSandboxOptions = {}
  ): Promise<SandboxEndpointInfo> {
    await this.stopSandbox(workspaceId);
    return this.ensureSandbox(userId, workspaceId, options);
  }

  async removeSandbox(workspaceId: string, purgeVolumes = false): Promise<boolean> {
    const name = this.containerName(workspaceId);
    const list = await this.docker.listContainers({ all: true, filters: { name: [name] } });
    const match = list.find((c) => c.Names.includes(`/${name}`));
    if (match) {
      const container = this.docker.getContainer(match.Id);
      if (match.State === "running") {
        await container.stop().catch(() => {});
      }
      await container.remove({ force: true });
    }
    this.tokenByWorkspace.delete(workspaceId);
    if (purgeVolumes) {
      const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_");
      await Promise.allSettled([
        this.docker.getVolume(`th_ws_${safe}`).remove({ force: true }),
        this.docker.getVolume(`th_data_${safe}`).remove({ force: true })
      ]);
    }
    return Boolean(match);
  }

  async listSandboxes(): Promise<SandboxEndpointInfo[]> {
    const list = await this.docker.listContainers({
      all: true,
      filters: { label: ["th.managed=true"] }
    });
    return list.map((c) => {
      const workspaceId = c.Labels["th.workspaceId"] ?? "default";
      const userId = c.Labels["th.userId"] ?? "default";
      const containerName = c.Names[0]?.replace(/^\//, "") ?? c.Id;
      const netIp = c.NetworkSettings?.Networks?.[this.networkName]?.IPAddress;
      const host = process.env.SANDBOX_DOCKER_ADDRESS_MODE === "dns" ? containerName : netIp || containerName;
      return {
        sandboxId: containerName,
        workspaceId,
        userId,
        status: c.State === "running" ? "running" : "stopped",
        image: c.Image,
        serverUrl: `http://${host}:14310`,
        vncWsUrl: `ws://${host}:6080`,
        internalToken: this.tokenByWorkspace.get(workspaceId),
        createdAt: new Date(c.Created * 1000).toISOString()
      };
    });
  }

  async getSandbox(workspaceId: string): Promise<SandboxEndpointInfo | null> {
    const all = await this.listSandboxes();
    return all.find((s) => s.workspaceId === workspaceId) ?? null;
  }

  async close(): Promise<void> {}
}

/**
 * 当 SANDBOX_RUNTIME=local-process 时使用的轻量级本地进程沙箱管理器
 * （例如集成测试或没有 Docker daemon 的本地开发环境）。
 */
export class LocalProcessSandboxLifecycleManager implements ISandboxLifecycleManager {
  private readonly instances = new Map<
    string,
    { info: SandboxEndpointInfo; server: HarnessServerInstance; dir: string }
  >();

  constructor(private readonly baseDataDir = path.join(os.tmpdir(), "th-cp-sandboxes")) {}

  async ensureSandbox(
    userId: string,
    workspaceId: string,
    options: EnsureSandboxOptions = {}
  ): Promise<SandboxEndpointInfo> {
    const existing = this.instances.get(workspaceId);
    if (existing) {
      existing.info.status = "running";
      return existing.info;
    }

    const dir = path.join(this.baseDataDir, workspaceId);
    const legacyDb = path.join(dir, ".tracking-harness", "sandbox.db");
    const dbPath = path.join(dir, ".tracking-harness", "harness.db");
    const useLegacy = await fs
      .access(legacyDb)
      .then(() => true)
      .catch(() => false);
    await fs.mkdir(dir, { recursive: true });
    const internalToken =
      options.internalToken?.trim() || crypto.randomBytes(24).toString("hex");
    const sandboxId = `local-sbx-${workspaceId}`;
    const driver = createLocalDriver({
      workspaceRoot: dir,
      dbPath: useLegacy ? legacyDb : dbPath,
      homeDir: dir,
      enableBrowser: false,
      hostLabel: "云端沙箱",
      environmentMode: "sandbox",
      sandboxId
    });
    const server = await createHarnessServer({
      driver,
      internalToken,
      allowLocalCustomProviders: false
    });
    const serverUrl = await server.listen(0, "127.0.0.1");

    const info: SandboxEndpointInfo = {
      sandboxId,
      workspaceId,
      userId,
      status: "running",
      image: "local-process",
      serverUrl,
      vncWsUrl: options.enableDesktop === false ? "" : "ws://127.0.0.1:6080",
      internalToken,
      createdAt: new Date().toISOString()
    };
    this.instances.set(workspaceId, { info, server, dir });
    return info;
  }

  async stopSandbox(workspaceId: string): Promise<boolean> {
    const item = this.instances.get(workspaceId);
    if (!item) return false;
    await item.server.close();
    item.info.status = "stopped";
    this.instances.delete(workspaceId);
    return true;
  }

  async restartSandbox(
    userId: string,
    workspaceId: string,
    options: EnsureSandboxOptions = {}
  ): Promise<SandboxEndpointInfo> {
    await this.stopSandbox(workspaceId);
    return this.ensureSandbox(userId, workspaceId, options);
  }

  async removeSandbox(workspaceId: string, purgeVolumes = false): Promise<boolean> {
    const stopped = await this.stopSandbox(workspaceId);
    if (purgeVolumes) {
      const dir = path.join(this.baseDataDir, workspaceId);
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    return stopped;
  }

  async listSandboxes(): Promise<SandboxEndpointInfo[]> {
    return Array.from(this.instances.values()).map((x) => x.info);
  }

  async getSandbox(workspaceId: string): Promise<SandboxEndpointInfo | null> {
    return this.instances.get(workspaceId)?.info ?? null;
  }

  async close(): Promise<void> {
    for (const item of this.instances.values()) {
      await item.server.close();
    }
    this.instances.clear();
  }
}

async function waitForHealth(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // 容器正在启动
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Sandbox health check timed out at ${url}`);
}
