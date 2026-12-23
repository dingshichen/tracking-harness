# Tracking Harness

[English](README.md) | 简体中文

面向**企业内部私有化部署**的多平台智能体执行框架（Agent Harness）与持久化云端机器人（Cloud Bot）平台，基于 **TypeScript + LangChain.js + Deep Agents** 构建，支持企业通过统一中控台自主管控员工的使用权限、模型接入、配额策略与审计合规。

## 包与应用（Packages & Apps）

- `packages/superagent-core`: 零外部运行时依赖的 Super-agent 纯领域引擎，负责 Trigger/Thread/Decision/Ticket/Assignment/Subscription/Outbox 确定性状态机、门控与卡片构建。
- `packages/protocol`: 共享通信协议，包含 JSON-RPC 2.0、WebSocket/SSE 事件信封（Event Envelopes）、Super-agent 工单/话题契约、会话状态机与平台无关驱动接口。
- `packages/harness-core`: 100% 平台无关的纯逻辑智能体引擎（包含 `createDeepAgent`、上下文白盒遥测、澄清式卡片、执行中实时纠偏（Mid-flight Steering）、行级 Diff 追踪器、浏览器接管（Browser Takeover）、Artifacts 产物发射器、侧边支线对话（Side Chat）以及 MCP 适配器）。
- `packages/driver-local`: 本地宿主机驱动，提供本地文件系统、ChildProcess/PTY Shell 终端、SQLite 检查点/存储/事件日志、本地 Playwright 以及 Git/系统环境检查器。
- `packages/driver-sandbox`: 云端沙箱内部驱动，提供持久化卷文件系统、Bash Shell、带 X11 图形界面的有头 Playwright 浏览器以及 PostgreSQL + Redis 检查点与事件回放存储。
- `packages/harness-server`: 统一守护进程服务，提供 HTTP JSON-RPC `/rpc`、WebSocket `/ws`、SSE `/events/:sessionId`（支持基于 `Last-Event-ID`/`afterSeq` 的事件回放）以及终端 PTY `/ws/terminal/:sessionId` 接口。
- `packages/ui`: 基于 React + `@assistant-ui/react` + Tailwind 构建的共享工作台 UI，实现 `desktop-design.md` 中的界面与交互规范。
- `apps/web`: 基于 Vite + React 构建的 Web 客户端，集成 `@novnc/novnc` 远程人工接管（Human Takeover）视窗。
- `apps/desktop`: 桌面端壳应用（仅提供 Windows 与 macOS 原生桌面端，使用 `src-tauri` Tauri v2；Linux 使用 Web 工作台）。
- `apps/control-plane`: 云端网关服务，负责将用户路由至持久化 Docker 沙箱，并提供 Cron/Webhook 自动化任务（Routines）调度与 noVNC 代理转发。
- `infra/sandbox-image`: 云端沙箱 Docker 镜像，打包集成 Xvfb + Openbox + x11vnc + websockify/noVNC + Playwright 与 `harness-server`。

## 模块依赖关系

### 1. Workspace 包静态依赖

各工作区包在 `package.json` 中的直接依赖关系如下（自左向右逐层收敛至共享协议层 `packages/protocol`）：

```mermaid
flowchart LR
  subgraph Apps["应用层 (apps/*)"]
    web["apps/web"]
    desktop["apps/desktop"]
    cp["apps/control-plane"]
  end

  subgraph ServerUI["服务与界面层"]
    ui["packages/ui"]
    server["packages/harness-server"]
  end

  subgraph CoreDrivers["核心引擎与驱动层"]
    core["packages/harness-core"]
    drvLocal["packages/driver-local"]
    drvSandbox["packages/driver-sandbox"]
  end

  subgraph Base["基础协议与领域层"]
    protocol["packages/protocol"]
    saCore["packages/superagent-core"]
  end

  web --> ui
  web --> protocol
  desktop --> ui
  desktop --> protocol

  cp --> server
  cp --> core
  cp --> drvLocal
  cp --> protocol
  cp --> saCore

  server --> core
  server --> drvLocal
  server --> drvSandbox
  server --> protocol
  server --> saCore

  ui --> protocol
  core --> protocol
  core --> saCore
  protocol --> saCore
  drvLocal --> protocol
  drvSandbox --> protocol
```

### 2. 运行时与部署拓扑

展示本地模式与云端沙箱模式下的进程调用、协议通信、容器编排及存储依赖：

```mermaid
flowchart TB
  subgraph Clients["客户端入口"]
    webClient["apps/web"]
    desktopClient["apps/desktop (Tauri)"]
  end

  subgraph LocalRuntime["本地运行模式"]
    localServer["packages/harness-server (--mode local)"]
  end

  subgraph CloudRuntime["云端沙箱模式"]
    controlPlane["apps/control-plane"]
    subgraph SandboxImg["infra/sandbox-image (Docker 容器)"]
      sandboxServer["packages/harness-server (--mode sandbox)"]
      vncStack["Xvfb + Openbox + x11vnc + websockify/noVNC"]
    end
    pg[("PostgreSQL")]
    redis[("Redis")]
  end

  webClient -->|"HTTP RPC / WS / SSE"| localServer
  webClient -->|"HTTP RPC / WS / SSE / noVNC"| controlPlane

  desktopClient -.->|"本地按需拉起守护进程"| localServer
  desktopClient -->|"HTTP RPC / WS / SSE (永远 Local Daemon)"| localServer
  desktopClient -.->|"仅认证与同步组织模型目录"| controlPlane
  localServer -.->|"仅组织模型经网关转发"| controlPlane

  controlPlane -->|"Docker 容器编排与代理转发"| sandboxServer
  controlPlane -.->|"local-process 回退模式"| localServer
  controlPlane -.->|"noVNC WebSocket 代理"| vncStack

  sandboxServer -.->|"有头浏览器画面 (DISPLAY=:99)"| vncStack
  sandboxServer -->|"driver-sandbox 检查点与持久化"| pg
  sandboxServer -->|"driver-sandbox 事件缓存与回放"| redis
```

> 说明：
> - **驱动解耦**：`packages/harness-core` 仅依赖 `packages/protocol`，不直接耦合具体驱动；在本地由 `packages/harness-server --mode local` 注入 `packages/driver-local`（SQLite + 本地宿主环境），在沙箱容器内由 `packages/harness-server --mode sandbox` 注入 `packages/driver-sandbox`（PostgreSQL + Redis + 持久化卷 + 有头 X11 浏览器）。
> - **镜像构建**：`infra/sandbox-image/Dockerfile` 在构建阶段编译打包 `packages/protocol`、`packages/harness-core`、`packages/driver-local`、`packages/driver-sandbox` 与 `packages/harness-server`，容器启动后通过 `supervisord` 拉起 `harness-server` 与虚拟桌面/noVNC 服务栈。

## 快速开始

```bash
pnpm install
pnpm build
pnpm test
```

启动本地守护进程与 Web 工作台：

```bash
pnpm dev:server
pnpm dev:web
```


---

## 中控系统与多端强制认证架构（Control Center）

本系统已实现企业级中控治理体系，核心职责划分如下：

- **统一中控后端与执行网关 (`apps/control-plane`, 默认端口 `17721`)**：
  - **PostgreSQL 独占存储**：组织、用户、成员角色（`platform_admin` / `org_admin` / `auditor` / `member`）、登录会话与吊销、工作区元数据、组织加密供应商密钥（AES-256-GCM）、模型目录与定价授权、额度配额、LLM 调用记账与不可篡改审计日志均由中控独占（支持外部 `POSTGRES_URL` 或无依赖开发/测试模式 `CONTROL_PLANE_DB_MODE=pglite`）。
  - **多协议 LLM 透明代理与配额拦截 (`/llm/:protocol/:modelId/*`)**：仅代理组织授权模型，支持 OpenAI Compatible、Anthropic、Google Gemini、DeepSeek 协议的密钥注入、流式 SSE / 非流式 Usage 真实提取、费用归集与月/日硬性限额拦截（已下线中控侧个人 BYOK 接口）。
  - **Super-agent 云端 Bot 引擎**：采用「确定性领域核心在中控 PG（`sa_*` 表 + 持久 `sa_effects` 队列 + `sa_outbox` 保序写侧），推理执行在 Bot 沙箱（每 Bot 全局常驻 Router + 每工单独立隔离 Worker `/work/<shortName>`）」的分层架构；支持直答与多任务并行不阻塞、话题快路径与 `sa_handback`、非阻塞 Attention 提问卡片、后台异步 `bg_start`、以及 Router/Worker 模型分层与单 Bot 并发上限治理。
  - **沙箱容器生命周期与内网代理**：`SANDBOX_RUNTIME=docker` 下每工作区对应 1 个独立容器 + `/data` 持久卷（运行期通过 `X-Harness-Internal-Token` 在 Docker 内部桥接网络 `th_sandbox_internal` 鉴权通信，不对外暴露明文密钥、不向沙箱注入中心 PG/Redis 凭据，且不 `PublishAllPorts`）。
- **独立中控管理控制台 (`apps/admin`, Vite 默认端口 `17722`)**：
  - 仅允许 `org_admin`（或 `platform_admin`）及只读 `auditor` 访问，普通 `member` 登录将被拦截；`auditor` 自动裁剪所有写操作按钮。
  - 提供平台总览、用户与会话强制吊销、工作区/沙箱启停、组织供应商（密钥脱敏+一键测速+拉取发布模型+定价/成员授权）、配额规则与用量计费看板、安全策略、运行数据代理巡检（`/data/harness.db` 状态/会话强停/Webhook 密钥轮换）以及审计日志检索。
- **独立沙箱持久化 (`packages/driver-sandbox` / `packages/harness-server`)**：
  - 云端沙箱与本地守护进程均使用各自 `/data/harness.db` SQLite 持久化对话、消息事件流、Artifacts 与 Routines；支持通过中控执行网关代理内部 JSON-RPC 查看运行数据。
- **Web 与桌面客户端 (`apps/web`, `apps/desktop`)**：
  - 强制要求接入中控登录（支持首次部署管理员初始化、JWT Access/Refresh 自动续期、桌面端 `Tauri` 原生持久化 Refresh Token）。
  - **Web 端（纯云端沙箱模式）**：永远经中控接入云端持久化沙箱，禁止添加自定义供应商，只能选用中控下发的组织托管模型并经中控 `/llm` 网关调用。
  - **Desktop 端（纯 Local Daemon 模式）**：与 Cloud Sandbox 彻底解耦，永远运行在本地 `harness-server`；登录中控后可同步使用组织托管模型（经中控网关代理），同时支持在本地添加自定义供应商并由本地守护进程直连上游端点，完全不经过中控。

### 中控台本地启动

```powershell
# 1. 启动统一中控后端（无外部 PG 时可设置 $env:CONTROL_PLANE_DB_MODE='pglite'）
pnpm dev:control-plane

# 2. 启动独立中控管理 Web 控制台（http://127.0.0.1:17722）
pnpm dev:admin

# 3. 启动主工作台 Web（http://127.0.0.1:17723）或桌面壳
pnpm dev:web
```

---

## 设计理念与参考

本项目致力于充分发挥 **LangChain.js** 框架生态优势以沉淀智能体工程最佳实践，并结合实际场景落地实践了 **DeepSeek Super-Agent** 的核心架构理念：

- **LangChain.js 与 Deep Agents 最佳实践**：基于 LangChain.js 与 Deep Agents（`createDeepAgent`、中间件编排、检查点与中断恢复、上下文白盒遥测等）构建可靠、可扩展且可观测的智能体执行链路。
  - 官方文档：[docs.langchain.com](https://docs.langchain.com) | [reference.langchain.com](https://reference.langchain.com)
  - 开源仓库：[langchain-ai/langchainjs](https://github.com/langchain-ai/langchainjs) · [langchain-ai/deepagentsjs](https://github.com/langchain-ai/deepagentsjs)
- **DeepSeek Super-Agent 理念实践**：借鉴并实践 DeepSeek Super-Agent 的设计思想，采用确定性领域状态机结合「常驻 Router + 独立隔离 Worker」的分层协同机制，支持非阻塞并行多任务与人工介入门控。
  - 开源仓库与设计文档：[deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（[设计哲学](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md)） · [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)

## 联系方式

本项目主要贡献人邮箱为 [foreverhuiqiao@gmail.com](mailto:foreverhuiqiao@gmail.com)，如需联系请发送邮件。
