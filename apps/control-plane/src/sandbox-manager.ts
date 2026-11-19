import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Docker from "dockerode";
import { createLocalDriver } from "@tracking-harness/driver-local";
import { createHarnessServer, type HarnessServerInstance } from "@tracking-harness/harness-server";

export interface SandboxEndpointInfo {
  sandboxId: string;
  workspaceId: string;
  userId: string;
  status: "running" | "stopped";
  serverUrl: string;
  vncWsUrl: string;
  createdAt: string;
}

export interface ISandboxLifecycleManager {
  ensureSandbox(userId: string, workspaceId: string): Promise<SandboxEndpointInfo>;
  stopSandbox(workspaceId: string): Promise<boolean>;
  listSandboxes(): Promise<SandboxEndpointInfo[]>;
  getSandbox(workspaceId: string): Promise<SandboxEndpointInfo | null>;
  close(): Promise<void>;
}

export interface DockerSandboxOptions {
  image?: string;
  networkName?: string;
  postgresUrl?: string;
  redisUrl?: string;
  dockerSocketPath?: string;
}

/**
 * Orchestrates per-workspace persistent container sandboxes via Docker Engine API,
 * attaching durable volumes (/workspace and /data) so browser cookies, files, and memory persist.
 */
export class DockerSandboxLifecycleManager implements ISandboxLifecycleManager {
  private readonly docker: Docker;
  private readonly image: string;
  private readonly networkName: string;
  private readonly postgresUrl: string;
  private readonly redisUrl: string;

  constructor(options: DockerSandboxOptions = {}) {
    this.docker = new Docker(
      options.dockerSocketPath ? { socketPath: options.dockerSocketPath } : undefined
    );
    this.image = options.image ?? process.env.SANDBOX_IMAGE ?? "tracking-harness/sandbox:latest";
    this.networkName = options.networkName ?? process.env.SANDBOX_DOCKER_NETWORK ?? "bridge";
    this.postgresUrl =
      options.postgresUrl ??
      process.env.POSTGRES_URL ??
      "postgresql://harness:harness@postgres:5432/tracking_harness";
    this.redisUrl = options.redisUrl ?? process.env.REDIS_URL ?? "redis://redis:6379";
  }

  private containerName(workspaceId: string): string {
    const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return `th-sandbox-${safe}`;
  }

  async ensureSandbox(userId: string, workspaceId: string): Promise<SandboxEndpointInfo> {
    const name = this.containerName(workspaceId);
    const existingList = await this.docker.listContainers({
      all: true,
      filters: { name: [name] }
    });
    const match = existingList.find((c) => c.Names.includes(`/${name}`));

    let container: Docker.Container;
    if (!match) {
      const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_");
      container = await this.docker.createContainer({
        name,
        Image: this.image,
        Env: [
          `SANDBOX_ID=${name}`,
          `HARNESS_DRIVER_MODE=sandbox`,
          `HARNESS_SERVER_HOST=0.0.0.0`,
          `HARNESS_SERVER_PORT=14310`,
          `POSTGRES_URL=${this.postgresUrl}`,
          `REDIS_URL=${this.redisUrl}`,
          `DISPLAY=:99`
        ],
        Labels: {
          "th.managed": "true",
          "th.userId": userId,
          "th.workspaceId": workspaceId
        },
        ExposedPorts: {
          "14310/tcp": {},
          "6080/tcp": {}
        },
        HostConfig: {
          NetworkMode: this.networkName,
          Binds: [
            `th_ws_${safe}:/workspace`,
            `th_data_${safe}:/data`
          ],
          PublishAllPorts: true,
          RestartPolicy: { Name: "unless-stopped" }
        }
      });
      await container.start();
    } else {
      container = this.docker.getContainer(match.Id);
      if (match.State !== "running") {
        await container.start();
      }
    }

    const inspect = await container.inspect();
    const ports = inspect.NetworkSettings.Ports ?? {};
    const hostPortServer = ports["14310/tcp"]?.[0]?.HostPort;
    const hostPortVnc = ports["6080/tcp"]?.[0]?.HostPort;
    const containerIp = inspect.NetworkSettings.IPAddress || "127.0.0.1";

    const serverUrl = hostPortServer
      ? `http://127.0.0.1:${hostPortServer}`
      : `http://${containerIp}:14310`;
    const vncWsUrl = hostPortVnc
      ? `ws://127.0.0.1:${hostPortVnc}`
      : `ws://${containerIp}:6080`;

    await waitForHealth(serverUrl, 15_000);

    return {
      sandboxId: name,
      workspaceId,
      userId,
      status: "running",
      serverUrl,
      vncWsUrl,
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

  async listSandboxes(): Promise<SandboxEndpointInfo[]> {
    const list = await this.docker.listContainers({
      all: true,
      filters: { label: ["th.managed=true"] }
    });
    return list.map((c) => {
      const workspaceId = c.Labels["th.workspaceId"] ?? "default";
      const userId = c.Labels["th.userId"] ?? "default";
      const port14310 = c.Ports.find((p) => p.PrivatePort === 14310)?.PublicPort;
      const port6080 = c.Ports.find((p) => p.PrivatePort === 6080)?.PublicPort;
      return {
        sandboxId: c.Names[0]?.replace(/^\//, "") ?? c.Id,
        workspaceId,
        userId,
        status: c.State === "running" ? "running" : "stopped",
        serverUrl: port14310 ? `http://127.0.0.1:${port14310}` : "http://127.0.0.1:14310",
        vncWsUrl: port6080 ? `ws://127.0.0.1:${port6080}` : "ws://127.0.0.1:6080",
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
 * Lightweight local-process sandbox manager used when SANDBOX_RUNTIME=local-process
 * (e.g. integration tests or local dev without Docker daemon).
 */
export class LocalProcessSandboxLifecycleManager implements ISandboxLifecycleManager {
  private readonly instances = new Map<
    string,
    { info: SandboxEndpointInfo; server: HarnessServerInstance; dir: string }
  >();

  constructor(private readonly baseDataDir = path.join(os.tmpdir(), "th-cp-sandboxes")) {}

  async ensureSandbox(userId: string, workspaceId: string): Promise<SandboxEndpointInfo> {
    const existing = this.instances.get(workspaceId);
    if (existing) {
      existing.info.status = "running";
      return existing.info;
    }

    const dir = path.join(this.baseDataDir, workspaceId);
    await fs.mkdir(dir, { recursive: true });
    const driver = createLocalDriver({
      workspaceRoot: dir,
      dbPath: path.join(dir, ".tracking-harness", "sandbox.db"),
      enableBrowser: false
    });
    const server = await createHarnessServer({ driver });
    const serverUrl = await server.listen(0, "127.0.0.1");

    const info: SandboxEndpointInfo = {
      sandboxId: `local-sbx-${workspaceId}`,
      workspaceId,
      userId,
      status: "running",
      serverUrl,
      vncWsUrl: "ws://127.0.0.1:6080",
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
      // Container booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Sandbox health check timed out at ${url}`);
}
