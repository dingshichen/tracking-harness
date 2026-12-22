import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { DockerSandboxLifecycleManager } from "../sandbox-manager.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SANDBOX_IMAGE_DIR = path.join(REPO_ROOT, "infra", "sandbox-image");
const CONFIGURE_MIRRORS_SH = path.join(SANDBOX_IMAGE_DIR, "configure-mirrors.sh");

function findBashExecutable(): string | null {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    try {
      const execPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
      const gitRoot = path.resolve(execPath, "..", "..", "..");
      candidates.push(
        path.join(gitRoot, "bin", "bash.exe"),
        path.join(gitRoot, "usr", "bin", "bash.exe")
      );
    } catch {
      // 忽略 git 不可用场景
    }
    candidates.push(
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe"
    );
  } else {
    candidates.push("bash");
  }
  for (const bin of candidates) {
    try {
      if (process.platform === "win32" && !fs.existsSync(bin)) continue;
      execFileSync(bin, ["--version"], { stdio: "ignore" });
      return bin;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return null;
}

describe("Cloud sandbox package mirror configuration (npm/pnpm/yarn, pip/uv, maven)", () => {
  it("embeds default CN mirror arguments and calls configure-mirrors.sh across sandbox Dockerfiles and deploy script", () => {
    const dockerfile = fs.readFileSync(path.join(SANDBOX_IMAGE_DIR, "Dockerfile"), "utf8");
    const baseDockerfile = fs.readFileSync(path.join(SANDBOX_IMAGE_DIR, "base.Dockerfile"), "utf8");
    const entrypoint = fs.readFileSync(path.join(SANDBOX_IMAGE_DIR, "entrypoint.sh"), "utf8");
    const deploySh = fs.readFileSync(path.join(REPO_ROOT, "deploy", "deploy.sh"), "utf8");

    expect(dockerfile).toContain("ARG NPM_REGISTRY=https://registry.npmmirror.com");
    expect(dockerfile).toContain("ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple");
    expect(dockerfile).toContain("ARG MAVEN_MIRROR_URL=https://maven.aliyun.com/repository/public");
    expect(dockerfile).toContain("/usr/local/bin/configure-mirrors.sh --system");
    // runtime-desktop 与 runtime 两个目标阶段都必须写入系统级镜像配置
    expect(dockerfile.match(/configure-mirrors\.sh --system/g)?.length).toBe(2);

    expect(baseDockerfile).toContain("ARG NPM_REGISTRY=https://registry.npmmirror.com");
    expect(baseDockerfile).toContain("ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple");
    expect(baseDockerfile).toContain("ARG MAVEN_MIRROR_URL=https://maven.aliyun.com/repository/public");
    expect(baseDockerfile).toContain("/usr/local/bin/configure-mirrors.sh --system");

    expect(entrypoint).toContain("/usr/local/bin/configure-mirrors.sh --user");
    expect(entrypoint).toContain("SANDBOX_NPM_REGISTRY");
    expect(entrypoint).toContain("SANDBOX_PIP_INDEX_URL");
    expect(entrypoint).toContain("SANDBOX_MAVEN_MIRROR_URL");

    expect(deploySh).toContain("PIP_INDEX_URL=${PIP_INDEX_URL}");
    expect(deploySh).toContain("MAVEN_MIRROR_URL=${MAVEN_MIRROR_URL}");
  });

  it("injects runtime mirror overrides into Docker sandbox containers and detects mirror env drift on stopped containers", async () => {
    const createdConfigs: Array<Record<string, unknown>> = [];
    const removedIds: string[] = [];
    let currentContainerEnv: string[] = [];
    let containerState: "none" | "running" | "exited" = "none";

    const fakeDocker = {
      getImage: vi.fn(() => ({
        inspect: vi.fn(async () => ({ Id: "sha256:sb-mirror-v1" }))
      })),
      listContainers: vi.fn(async () => {
        if (containerState === "none") return [];
        return [
          {
            Id: "cid_ws_mirror",
            Names: ["/th-sandbox-ws_mirror"],
            Image: "tracking-harness/sandbox:latest",
            ImageID: "sha256:sb-mirror-v1",
            State: containerState,
            Created: Math.floor(Date.now() / 1000),
            Labels: {
              "th.managed": "true",
              "th.workspaceId": "ws_mirror",
              "th.userId": "usr_1"
            },
            NetworkSettings: { Networks: { th_sandbox_internal: { IPAddress: "172.20.0.55" } } }
          }
        ];
      }),
      getContainer: vi.fn(() => ({
        inspect: vi.fn(async () => ({
          Id: "cid_ws_mirror",
          Image: "sha256:sb-mirror-v1",
          Created: new Date().toISOString(),
          Config: {
            Image: "tracking-harness/sandbox:latest",
            Env: currentContainerEnv
          },
          NetworkSettings: { Networks: { th_sandbox_internal: { IPAddress: "172.20.0.55" } } }
        })),
        start: vi.fn(async () => {
          containerState = "running";
        }),
        remove: vi.fn(async () => {
          removedIds.push("cid_ws_mirror");
          containerState = "none";
        })
      })),
      createContainer: vi.fn(async (cfg: Record<string, unknown>) => {
        const labels = (cfg.Labels as Record<string, string> | undefined) ?? {};
        if (labels["th.helper"] === "volume-chown") {
          return {
            start: vi.fn(async () => {}),
            wait: vi.fn(async () => ({ StatusCode: 0 })),
            remove: vi.fn(async () => {})
          };
        }
        createdConfigs.push(cfg);
        currentContainerEnv = (cfg.Env as string[]) ?? [];
        containerState = "running";
        return {
          id: "cid_ws_mirror",
          start: vi.fn(async () => {}),
          inspect: vi.fn(async () => ({
            Id: "cid_ws_mirror",
            Image: "sha256:sb-mirror-v1",
            Created: new Date().toISOString(),
            Config: {
              Image: String(cfg.Image),
              Env: currentContainerEnv
            },
            NetworkSettings: { Networks: { th_sandbox_internal: { IPAddress: "172.20.0.55" } } }
          })),
          remove: vi.fn(async () => {})
        };
      })
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;

    try {
      // 1. 首次创建：未配置覆写时不冗余注入 SANDBOX_* 镜像源变量
      const mgrDefault = new DockerSandboxLifecycleManager({
        mirrorConfig: { npmRegistry: "", pipIndexUrl: "", mavenMirrorUrl: "" }
      });
      (mgrDefault as unknown as { docker: unknown }).docker = fakeDocker;
      await mgrDefault.ensureSandbox("usr_1", "ws_mirror", { enableDesktop: false });
      expect(createdConfigs).toHaveLength(1);
      const env1 = createdConfigs[0]!.Env as string[];
      expect(env1.some((e) => e.startsWith("SANDBOX_NPM_REGISTRY="))).toBe(false);
      expect(env1.some((e) => e.startsWith("SANDBOX_PIP_INDEX_URL="))).toBe(false);
      expect(env1.some((e) => e.startsWith("SANDBOX_MAVEN_MIRROR_URL="))).toBe(false);

      // 2. 沙箱停止后，如果管理员配置了新的运行态镜像源覆写，再次唤醒应自动重建并注入新变量
      containerState = "exited";
      const mgrCustom = new DockerSandboxLifecycleManager({
        mirrorConfig: {
          npmRegistry: "https://mirrors.cloud.tencent.com/npm/",
          pipIndexUrl: "https://mirrors.aliyun.com/pypi/simple/",
          mavenMirrorUrl: "https://maven.aliyun.com/repository/public"
        }
      });
      (mgrCustom as unknown as { docker: unknown }).docker = fakeDocker;
      await mgrCustom.ensureSandbox("usr_1", "ws_mirror", { enableDesktop: false });
      expect(removedIds).toEqual(["cid_ws_mirror"]);
      expect(createdConfigs).toHaveLength(2);
      const env2 = createdConfigs[1]!.Env as string[];
      expect(env2).toContain("SANDBOX_NPM_REGISTRY=https://mirrors.cloud.tencent.com/npm/");
      expect(env2).toContain("SANDBOX_PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/");
      expect(env2).toContain("SANDBOX_MAVEN_MIRROR_URL=https://maven.aliyun.com/repository/public");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("generates valid npmrc, yarnrc, pip.conf, uv.toml and Maven settings.xml via configure-mirrors.sh", () => {
    const bashBin = findBashExecutable();
    if (!bashBin) {
      return;
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "th-mirrors-test-"));
    try {
      // 1. --system 默认国内镜像源
      const sysRoot = path.join(tmpRoot, "sys-default");
      fs.mkdirSync(path.join(sysRoot, "home", "harness"), { recursive: true });
      execFileSync(bashBin, [CONFIGURE_MIRRORS_SH, "--system"], {
        env: {
          ...process.env,
          MIRROR_ROOT_PREFIX: sysRoot.replace(/\\/g, "/"),
          NPM_REGISTRY: "https://registry.npmmirror.com",
          PIP_INDEX_URL: "https://pypi.tuna.tsinghua.edu.cn/simple",
          MAVEN_MIRROR_URL: "https://maven.aliyun.com/repository/public"
        },
        stdio: "pipe"
      });

      expect(fs.readFileSync(path.join(sysRoot, "usr/local/etc/npmrc"), "utf8")).toBe(
        "registry=https://registry.npmmirror.com\n"
      );
      expect(fs.readFileSync(path.join(sysRoot, "etc/npmrc"), "utf8")).toBe(
        "registry=https://registry.npmmirror.com\n"
      );
      expect(fs.readFileSync(path.join(sysRoot, "etc/yarnrc"), "utf8")).toBe(
        'registry "https://registry.npmmirror.com"\n'
      );

      const pipConf = fs.readFileSync(path.join(sysRoot, "etc/pip.conf"), "utf8");
      expect(pipConf).toContain("index-url = https://pypi.tuna.tsinghua.edu.cn/simple");
      expect(pipConf).toContain("trusted-host = pypi.tuna.tsinghua.edu.cn");

      const uvToml = fs.readFileSync(path.join(sysRoot, "etc/uv/uv.toml"), "utf8");
      expect(uvToml).toContain('url = "https://pypi.tuna.tsinghua.edu.cn/simple"');
      expect(uvToml).toContain("default = true");

      for (const rel of [
        "etc/maven/settings.xml",
        "root/.m2/settings.xml",
        "home/harness/.m2/settings.xml"
      ]) {
        const xml = fs.readFileSync(path.join(sysRoot, rel), "utf8");
        expect(xml).toContain("<id>th-mirror</id>");
        expect(xml).toContain("<url>https://maven.aliyun.com/repository/public</url>");
        expect(xml).toContain("<mirrorOf>central</mirrorOf>");
      }

      // 2. --system 设为 off 时跳过写入
      const sysDisabled = path.join(tmpRoot, "sys-off");
      fs.mkdirSync(sysDisabled, { recursive: true });
      execFileSync(bashBin, [CONFIGURE_MIRRORS_SH, "--system"], {
        env: {
          ...process.env,
          MIRROR_ROOT_PREFIX: sysDisabled.replace(/\\/g, "/"),
          NPM_REGISTRY: "off",
          PIP_INDEX_URL: "none",
          MAVEN_MIRROR_URL: "false"
        },
        stdio: "pipe"
      });
      expect(fs.existsSync(path.join(sysDisabled, "usr/local/etc/npmrc"))).toBe(false);
      expect(fs.existsSync(path.join(sysDisabled, "etc/pip.conf"))).toBe(false);
      expect(fs.existsSync(path.join(sysDisabled, "etc/maven/settings.xml"))).toBe(false);

      // 3. --user 运行态覆盖：支持自定义源（含端口与查询参数 XML 转义）与 off 回退官方源
      const userHome = path.join(tmpRoot, "user-home");
      fs.mkdirSync(userHome, { recursive: true });
      execFileSync(bashBin, [CONFIGURE_MIRRORS_SH, "--user"], {
        env: {
          ...process.env,
          MIRROR_HOME_DIR: userHome.replace(/\\/g, "/"),
          SANDBOX_NPM_REGISTRY: "off",
          SANDBOX_PIP_INDEX_URL: "http://user:pass@mirrors.internal.local:8443/pypi/simple",
          SANDBOX_MAVEN_MIRROR_URL: "https://nexus.internal/repo?a=1&b=2"
        },
        stdio: "pipe"
      });
      expect(fs.readFileSync(path.join(userHome, ".npmrc"), "utf8")).toBe(
        "registry=https://registry.npmjs.org/\n"
      );
      const userPip = fs.readFileSync(path.join(userHome, ".config/pip/pip.conf"), "utf8");
      expect(userPip).toContain("index-url = http://user:pass@mirrors.internal.local:8443/pypi/simple");
      expect(userPip).toContain("trusted-host = mirrors.internal.local");
      const userMvn = fs.readFileSync(path.join(userHome, ".m2/settings.xml"), "utf8");
      expect(userMvn).toContain("<url>https://nexus.internal/repo?a=1&amp;b=2</url>");

      // 4. --user 将 pip/maven 也设为 off 时，回退官方源覆盖系统级配置
      execFileSync(bashBin, [CONFIGURE_MIRRORS_SH, "--user"], {
        env: {
          ...process.env,
          MIRROR_HOME_DIR: userHome.replace(/\\/g, "/"),
          SANDBOX_PIP_INDEX_URL: "off",
          SANDBOX_MAVEN_MIRROR_URL: "none"
        },
        stdio: "pipe"
      });
      expect(fs.readFileSync(path.join(userHome, ".config/pip/pip.conf"), "utf8")).toContain(
        "index-url = https://pypi.org/simple"
      );
      expect(fs.readFileSync(path.join(userHome, ".m2/settings.xml"), "utf8")).toContain(
        "<url>https://repo.maven.apache.org/maven2</url>"
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
