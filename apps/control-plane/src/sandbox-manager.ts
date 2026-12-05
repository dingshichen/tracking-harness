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
  /** 当容器已停止且镜像版本落后时，自动保留持久化卷并用最新目标镜像重建（默认 true）。 */
  autoUpgradeWhenStopped?: boolean;
}

export interface RecreateSandboxOptions extends EnsureSandboxOptions {
  /** 停止旧容器时给守护进程排空与 SQLite WAL 落盘的宽限秒数（默认 30s）。 */
  stopTimeoutSec?: number;
}

export interface TargetSandboxImageInfo {
  image: string;
  imageId: string;
}

export interface SandboxEndpointInfo {
  sandboxId: string;
  workspaceId: string;
  userId: string;
  status: "running" | "stopped" | "error";
  image?: string;
  /** 创建该容器时使用的底层镜像摘要（Docker Image ID / sha256），用于精准判断是否需要平滑升级。 */
  imageId?: string;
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
  /** 仅删除容器本体、100% 保留 /workspace 与 /data 持久化卷，并用目标最新镜像重新创建启动。 */
  recreateSandbox?(
    userId: string,
    workspaceId: string,
    options?: RecreateSandboxOptions
  ): Promise<SandboxEndpointInfo>;
  /** 查询当前宿主机目标沙箱镜像的真实 Image ID（用于比对 :latest 是否已更新）。 */
  getTargetImageInfo?(image?: string): Promise<TargetSandboxImageInfo | null>;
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
 * 支持镜像摘要识别与保留数据卷的零打断平滑重建升级。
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

  private extractEnvValue(envList: string[] | undefined, key: string): string | undefined {
    const prefix = `${key}=`;
    return envList?.find((e) => e.startsWith(prefix))?.slice(prefix.length);
  }

  async getTargetImageInfo(image?: string): Promise<TargetSandboxImageInfo | null> {
    const targetImage = image?.trim() || this.image;
    try {
      const info = await this.docker.getImage(targetImage).inspect();
      if (!info?.Id) return null;
      return {
        image: targetImage,
        imageId: info.Id
      };
    } catch {
      return null;
    }
  }

  private async createAndStartContainer(
    userId: string,
    workspaceId: string,
    params: {
      targetImage: string;
      targetImageId?: string;
      internalToken: string;
      enableDesktop: boolean;
      limits?: SandboxResourceLimits;
    }
  ): Promise<Docker.Container> {
    const name = this.containerName(workspaceId);
    const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const limits = {
      memoryBytes: params.limits?.memoryBytes ?? this.defaultLimits.memoryBytes,
      nanoCpus: params.limits?.nanoCpus ?? this.defaultLimits.nanoCpus,
      pidsLimit: params.limits?.pidsLimit ?? this.defaultLimits.pidsLimit
    };
    const containerEnv = [
      `SANDBOX_ID=${name}`,
      `HARNESS_DRIVER_MODE=sandbox`,
      `HARNESS_SERVER_HOST=0.0.0.0`,
      `HARNESS_SERVER_PORT=14310`,
      `SANDBOX_WORKSPACE_DIR=/workspace`,
      `SANDBOX_DATA_DIR=/data`,
      `SANDBOX_DB_PATH=/data/harness.db`,
      `HARNESS_INTERNAL_TOKEN=${params.internalToken}`,
      `SANDBOX_ENABLE_DESKTOP=${params.enableDesktop ? "true" : "false"}`,
      ...(params.enableDesktop ? ["DISPLAY=:99"] : [])
    ];
    const container = await this.docker.createContainer({
      name,
      Image: params.targetImage,
      Env: containerEnv,
      Labels: {
        "th.managed": "true",
        "th.userId": userId,
        "th.workspaceId": workspaceId,
        "th.imageTag": params.targetImage,
        ...(params.targetImageId ? { "th.imageId": params.targetImageId } : {})
      },
      ExposedPorts: params.enableDesktop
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
    return container;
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
    const targetImgInfo = await this.getTargetImageInfo(targetImage);
    let internalToken =
      options.internalToken?.trim() ||
      this.tokenByWorkspace.get(workspaceId) ||
      crypto.randomBytes(32).toString("hex");
    this.tokenByWorkspace.set(workspaceId, internalToken);

    let container: Docker.Container;
    let enableDesktop = options.enableDesktop !== false;

    if (!match) {
      container = await this.createAndStartContainer(userId, workspaceId, {
        targetImage,
        targetImageId: targetImgInfo?.imageId,
        internalToken,
        enableDesktop,
        limits: options.limits
      });
    } else {
      container = this.docker.getContainer(match.Id);
      const preInspect = await container.inspect();
      const envToken = this.extractEnvValue(preInspect.Config?.Env, "HARNESS_INTERNAL_TOKEN");
      if (envToken) {
        internalToken = envToken;
        this.tokenByWorkspace.set(workspaceId, envToken);
      }
      const envDesktop = this.extractEnvValue(preInspect.Config?.Env, "SANDBOX_ENABLE_DESKTOP");
      if (options.enableDesktop === undefined && envDesktop !== undefined) {
        enableDesktop = envDesktop !== "false";
      }

      const autoUpgradeStopped = options.autoUpgradeWhenStopped !== false;
      const imageOutdated = Boolean(
        targetImgInfo?.imageId && preInspect.Image && preInspect.Image !== targetImgInfo.imageId
      );

      if (match.State !== "running" && autoUpgradeStopped && imageOutdated) {
        // 已停止容器镜像版本落后时，保留数据卷无缝删壳并用最新镜像重建
        await container.remove({ force: true });
        container = await this.createAndStartContainer(userId, workspaceId, {
          targetImage,
          targetImageId: targetImgInfo?.imageId,
          internalToken,
          enableDesktop,
          limits: options.limits
        });
      } else if (match.State !== "running") {
        await container.start();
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
      imageId: inspect.Image || targetImgInfo?.imageId,
      serverUrl,
      vncWsUrl: enableDesktop ? vncWsUrl : "",
      internalToken,
      createdAt: inspect.Created
    };
  }

  /**
   * 仅替换容器本体、100% 保留 /workspace 与 /data 持久化卷，并用最新目标镜像重新启动。
   * @author ding.shichen
   */
  async recreateSandbox(
    userId: string,
    workspaceId: string,
    options: RecreateSandboxOptions = {}
  ): Promise<SandboxEndpointInfo> {
    const name = this.containerName(workspaceId);
    const existingList = await this.docker.listContainers({
      all: true,
      filters: { name: [name] }
    });
    const match = existingList.find((c) => c.Names.includes(`/${name}`));

    let preservedToken = options.internalToken?.trim() || this.tokenByWorkspace.get(workspaceId);
    let preservedDesktop = options.enableDesktop;
    const stopTimeoutSec = Math.max(5, options.stopTimeoutSec ?? 30);

    if (match) {
      const oldContainer = this.docker.getContainer(match.Id);
      const oldInspect = await oldContainer.inspect().catch(() => null);
      if (oldInspect) {
        const envToken = this.extractEnvValue(oldInspect.Config?.Env, "HARNESS_INTERNAL_TOKEN");
        if (envToken) {
          preservedToken = envToken;
          this.tokenByWorkspace.set(workspaceId, envToken);
        }
        const envDesktop = this.extractEnvValue(oldInspect.Config?.Env, "SANDBOX_ENABLE_DESKTOP");
        if (preservedDesktop === undefined && envDesktop !== undefined) {
          preservedDesktop = envDesktop !== "false";
        }
      }
      if (match.State === "running") {
        await oldContainer.stop({ t: stopTimeoutSec }).catch(() => {});
      }
      await oldContainer.remove({ force: true });
    }

    return this.ensureSandbox(userId, workspaceId, {
      ...options,
      internalToken: preservedToken,
      enableDesktop: preservedDesktop
    });
  }

  async stopSandbox(workspaceId: string): Promise<boolean> {
    const name = this.containerName(workspaceId);
    const list = await this.docker.listContainers({ all: true, filters: { name: [name] } });
    const match = list.find((c) => c.Names.includes(`/${name}`));
    if (!match) return false;
    const container = this.docker.getContainer(match.Id);
    if (match.State === "running") {
      await container.stop({ t: 30 });
    }
    return true;
  }

  async restartSandbox(
    userId: string,
    workspaceId: string,
    options: EnsureSandboxOptions = {}
  ): Promise<SandboxEndpointInfo> {
    return this.recreateSandbox(userId, workspaceId, options);
  }

  async removeSandbox(workspaceId: string, purgeVolumes = false): Promise<boolean> {
    const name = this.containerName(workspaceId);
    const list = await this.docker.listContainers({ all: true, filters: { name: [name] } });
    const match = list.find((c) => c.Names.includes(`/${name}`));
    if (match) {
      const container = this.docker.getContainer(match.Id);
      if (match.State === "running") {
        await container.stop({ t: 30 }).catch(() => {});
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
        imageId: c.ImageID || c.Labels["th.imageId"] || undefined,
        serverUrl: `http://${host}:14310`,
        vncWsUrl: `ws://${host}:6080`,
        internalToken: this.tokenByWorkspace.get(workspaceId),
        createdAt: new Date(c.Created * 1000).toISOString()
      };
    });
  }

  async getSandbox(workspaceId: string): Promise<SandboxEndpointInfo | null> {
    const all = await this.listSandboxes();
    const endpoint = all.find((s) => s.workspaceId === workspaceId);
    if (endpoint?.status === "running" && !endpoint.internalToken) {
      const inspect = await this.docker.getContainer(endpoint.sandboxId).inspect().catch(() => null);
      const token = this.extractEnvValue(inspect?.Config?.Env, "HARNESS_INTERNAL_TOKEN");
      if (token) {
        this.tokenByWorkspace.set(workspaceId, token);
        endpoint.internalToken = token;
      }
    }
    return endpoint ?? null;
  }

  async close(): Promise<void> {}
}

/**
 * 当 SANDBOX_RUNTIME=local-process 时使用的轻量级本地进程沙箱管理器
 * （例如集成测试或没有 Docker daemon 的本地开发环境）。
 * 支持模拟目标镜像版本变更与保留本地数据目录的平滑重建，便于端到端回归测试。
 */
export class LocalProcessSandboxLifecycleManager implements ISandboxLifecycleManager {
  private readonly instances = new Map<
    string,
    { info: SandboxEndpointInfo; server: HarnessServerInstance; dir: string }
  >();
  private targetImageName = "local-process:latest";
  private targetImageId = "local-img-v1";

  constructor(private readonly baseDataDir = path.join(os.tmpdir(), "th-cp-sandboxes")) {}

  /** 供集成测试动态切换目标镜像版本以验证零打断滚动升级流程。 */
  setTargetImageVersion(imageId: string, imageName = this.targetImageName): void {
    this.targetImageId = imageId;
    this.targetImageName = imageName;
  }

  async getTargetImageInfo(image?: string): Promise<TargetSandboxImageInfo | null> {
    return {
      image: image?.trim() || this.targetImageName,
      imageId: this.targetImageId
    };
  }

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
      image: options.image?.trim() || this.targetImageName,
      imageId: this.targetImageId,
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

  async recreateSandbox(
    userId: string,
    workspaceId: string,
    options: RecreateSandboxOptions = {}
  ): Promise<SandboxEndpointInfo> {
    const prev = this.instances.get(workspaceId);
    const preservedToken = options.internalToken?.trim() || prev?.info.internalToken;
    await this.stopSandbox(workspaceId);
    return this.ensureSandbox(userId, workspaceId, {
      ...options,
      internalToken: preservedToken
    });
  }

  async restartSandbox(
    userId: string,
    workspaceId: string,
    options: EnsureSandboxOptions = {}
  ): Promise<SandboxEndpointInfo> {
    return this.recreateSandbox(userId, workspaceId, options);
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
