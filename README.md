# Tracking Harness

基于 **TypeScript + LangChain.js + Deep Agents** 构建的多平台智能体执行框架（Agent Harness）与持久化云端机器人（Cloud Bot）。

## 包与应用（Packages & Apps）

- `packages/protocol`: 共享通信协议，包含 JSON-RPC 2.0、WebSocket/SSE 事件信封（Event Envelopes）、会话状态机与平台无关驱动接口。
- `packages/harness-core`: 100% 平台无关的纯逻辑智能体引擎（包含 `createDeepAgent`、上下文白盒遥测、澄清式卡片、执行中实时纠偏（Mid-flight Steering）、行级 Diff 追踪器、浏览器接管（Browser Takeover）、Artifacts 产物发射器、侧边支线对话（Side Chat）以及 MCP 适配器）。
- `packages/driver-local`: 本地宿主机驱动，提供本地文件系统、ChildProcess/PTY Shell 终端、SQLite 检查点/存储/事件日志、本地 Playwright 以及 Git/系统环境检查器。
- `packages/driver-sandbox`: 云端沙箱内部驱动，提供持久化卷文件系统、Bash Shell、带 X11 图形界面的有头 Playwright 浏览器以及 PostgreSQL + Redis 检查点与事件回放存储。
- `packages/harness-server`: 统一守护进程服务，提供 HTTP JSON-RPC `/rpc`、WebSocket `/ws`、SSE `/events/:sessionId`（支持基于 `Last-Event-ID`/`afterSeq` 的事件回放）以及终端 PTY `/ws/terminal/:sessionId` 接口。
- `packages/ui`: 基于 React + `@assistant-ui/react` + Tailwind 构建的共享工作台 UI，实现 `desktop-design.md` 中的界面与交互规范。
- `apps/web`: 基于 Vite + React 构建的 Web 客户端，集成 `@novnc/novnc` 远程人工接管（Human Takeover）视窗。
- `apps/desktop`: 桌面端壳应用（Windows 与 macOS 使用 `src-tauri` Tauri v2；Linux 使用 `electron`）。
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

  subgraph Base["基础协议层"]
    protocol["packages/protocol"]
  end

  web --> ui
  web --> protocol
  desktop --> ui
  desktop --> protocol

  cp --> server
  cp --> core
  cp --> drvLocal
  cp --> protocol

  server --> core
  server --> drvLocal
  server --> drvSandbox
  server --> protocol

  ui --> protocol
  core --> protocol
  drvLocal --> protocol
  drvSandbox --> protocol
```

### 2. 运行时与部署拓扑

展示本地模式与云端沙箱模式下的进程调用、协议通信、容器编排及存储依赖：

```mermaid
flowchart TB
  subgraph Clients["客户端入口"]
    webClient["apps/web"]
    desktopClient["apps/desktop (Tauri / Electron)"]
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
  desktopClient -->|"HTTP RPC / WS / SSE"| localServer
  desktopClient -->|"HTTP RPC / WS / SSE / noVNC"| controlPlane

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
