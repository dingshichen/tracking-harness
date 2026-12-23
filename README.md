# Tracking Harness

English | [简体中文](README.zh-CN.md)

An **enterprise self-hosted (on-premises)** multi-platform Agent Harness and persistent Cloud Bot platform built with **TypeScript + LangChain.js + Deep Agents**, enabling organizations to centrally govern and control employee usage, access permissions, model catalogs, quotas, and audit compliance.

## Screenshots

### Control Center Admin Console (`apps/admin`)

![Control Center Admin Console — Bot Fleet Overview](docs/imag2.png)

### Cloud Web Workbench (`apps/web`)

![Cloud Web Workbench — Multi-Bot Group Chat](docs/imag3.png)

### Desktop Client (`apps/desktop`)

![Desktop Client — Local Daemon Workbench](docs/imag1.png)

## Packages & Apps

- `packages/superagent-core`: Zero-runtime-dependency pure domain engine for Super-agent, responsible for deterministic state machines, gating, and card builders across Trigger, Thread, Decision, Ticket, Assignment, Subscription, and Outbox.
- `packages/protocol`: Shared communication protocol containing JSON-RPC 2.0, WebSocket/SSE event envelopes, Super-agent ticket/thread contracts, session state machines, and platform-agnostic driver interfaces.
- `packages/harness-core`: 100% platform-agnostic pure-logic agent engine (including `createDeepAgent`, white-box context telemetry, clarification cards, mid-flight steering, line-level diff tracker, browser takeover, artifact emitter, side chat, and MCP adapters).
- `packages/driver-local`: Local host driver providing local filesystem access, ChildProcess/PTY shell terminal, SQLite checkpoints/storage/event logs, local Playwright, and Git/system environment inspector.
- `packages/driver-sandbox`: Cloud sandbox internal driver providing persistent volume filesystem, Bash shell, headed Playwright browser with X11 GUI, and PostgreSQL + Redis checkpoints and event replay storage.
- `packages/harness-server`: Unified daemon service providing HTTP JSON-RPC `/rpc`, WebSocket `/ws`, SSE `/events/:sessionId` (with `Last-Event-ID`/`afterSeq` event replay), and PTY terminal `/ws/terminal/:sessionId` endpoints.
- `packages/ui`: Shared workbench UI built with React + `@assistant-ui/react` + Tailwind, implementing the UI and interaction specifications in `desktop-design.md`.
- `apps/web`: Web client built with Vite + React, integrating `@novnc/novnc` for remote human takeover viewports.
- `apps/desktop`: Desktop shell application (native desktop builds for Windows and macOS only, powered by `src-tauri` Tauri v2; Linux uses the Web workbench).
- `apps/control-plane`: Cloud gateway service responsible for routing users to persistent Docker sandboxes, scheduling Cron/Webhook Routines, and proxying noVNC traffic.
- `infra/sandbox-image`: Cloud sandbox Docker image bundling Xvfb + Openbox + x11vnc + websockify/noVNC + Playwright and `harness-server`.

## Module Dependencies

### 1. Workspace Package Static Dependencies

Direct dependencies across workspace packages in `package.json` (converging from left to right into the shared protocol layer `packages/protocol`):

```mermaid
flowchart LR
  subgraph Apps["Apps (apps/*)"]
    web["apps/web"]
    desktop["apps/desktop"]
    cp["apps/control-plane"]
  end

  subgraph ServerUI["Server & UI"]
    ui["packages/ui"]
    server["packages/harness-server"]
  end

  subgraph CoreDrivers["Core Engine & Drivers"]
    core["packages/harness-core"]
    drvLocal["packages/driver-local"]
    drvSandbox["packages/driver-sandbox"]
  end

  subgraph Base["Base Protocol & Domain"]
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

### 2. Runtime & Deployment Topology

Process calls, protocol communication, container orchestration, and storage dependencies across Local Mode and Cloud Sandbox Mode:

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    webClient["apps/web"]
    desktopClient["apps/desktop (Tauri)"]
  end

  subgraph LocalRuntime["Local Runtime"]
    localServer["packages/harness-server (--mode local)"]
  end

  subgraph CloudRuntime["Cloud Sandbox Runtime"]
    controlPlane["apps/control-plane"]
    subgraph SandboxImg["infra/sandbox-image (Docker Container)"]
      sandboxServer["packages/harness-server (--mode sandbox)"]
      vncStack["Xvfb + Openbox + x11vnc + websockify/noVNC"]
    end
    pg[("PostgreSQL")]
    redis[("Redis")]
  end

  webClient -->|"HTTP RPC / WS / SSE"| localServer
  webClient -->|"HTTP RPC / WS / SSE / noVNC"| controlPlane

  desktopClient -.->|"On-demand local daemon startup"| localServer
  desktopClient -->|"HTTP RPC / WS / SSE (Always Local Daemon)"| localServer
  desktopClient -.->|"Auth & org model catalog sync only"| controlPlane
  localServer -.->|"Org models proxied via gateway only"| controlPlane

  controlPlane -->|"Docker orchestration & proxy forwarding"| sandboxServer
  controlPlane -.->|"local-process fallback mode"| localServer
  controlPlane -.->|"noVNC WebSocket proxy"| vncStack

  sandboxServer -.->|"Headed browser display (DISPLAY=:99)"| vncStack
  sandboxServer -->|"driver-sandbox checkpoints & persistence"| pg
  sandboxServer -->|"driver-sandbox event cache & replay"| redis
```

> Notes:
> - **Driver Decoupling**: `packages/harness-core` depends only on `packages/protocol` and has no direct coupling to specific drivers. Locally, `packages/harness-server --mode local` injects `packages/driver-local` (SQLite + local host environment); inside sandbox containers, `packages/harness-server --mode sandbox` injects `packages/driver-sandbox` (PostgreSQL + Redis + persistent volume + headed X11 browser).
> - **Image Build**: `infra/sandbox-image/Dockerfile` compiles and bundles `packages/protocol`, `packages/harness-core`, `packages/driver-local`, `packages/driver-sandbox`, and `packages/harness-server` during the build stage. At container startup, `supervisord` launches `harness-server` alongside the virtual desktop/noVNC stack.

## Quick Start

```bash
pnpm install
pnpm build
pnpm test
```

Start the local daemon and Web workbench:

```bash
pnpm dev:server
pnpm dev:web
```

---

## Control Center & Multi-Client Mandatory Authentication Architecture

This system implements an enterprise-grade Control Center governance architecture with the following core responsibilities:

- **Unified Control Plane & Execution Gateway (`apps/control-plane`, default port `17721`)**:
  - **Exclusive PostgreSQL Storage**: Organizations, users, member roles (`platform_admin` / `org_admin` / `auditor` / `member`), login sessions and revocations, workspace metadata, AES-256-GCM encrypted organization provider keys, model catalogs and pricing/authorization, quota rules, LLM usage metering, and immutable audit logs are exclusively managed by the Control Plane (supports external `POSTGRES_URL` or zero-dependency dev/test mode via `CONTROL_PLANE_DB_MODE=pglite`).
  - **Multi-Protocol LLM Transparent Proxy & Quota Interception (`/llm/:protocol/:modelId/*`)**: Proxies only organization-authorized models, supporting key injection for OpenAI Compatible, Anthropic, Google Gemini, and DeepSeek protocols, real-time usage extraction for streaming SSE and non-streaming responses, cost aggregation, and hard daily/monthly quota enforcement (control-plane-side personal BYOK endpoints have been deprecated).
  - **Super-agent Cloud Bot Engine**: Uses a layered architecture with a deterministic domain core in Control Plane PostgreSQL (`sa_*` tables + persistent `sa_effects` queue + ordered `sa_outbox` writer) and inference execution inside the Bot sandbox (one global resident Router per Bot + isolated per-ticket Workers at `/work/<shortName>`). Supports direct replies and non-blocking parallel multi-tasking, thread fast-path with `sa_handback`, non-blocking Attention question cards, async background `bg_start`, and Router/Worker model tiering with per-Bot concurrency limits.
  - **Sandbox Container Lifecycle & Internal Network Proxy**: Under `SANDBOX_RUNTIME=docker`, each workspace maps to 1 dedicated container + `/data` persistent volume. Runtime traffic authenticates over the internal Docker bridge network `th_sandbox_internal` via `X-Harness-Internal-Token`, without exposing plaintext keys, injecting central PG/Redis credentials into sandboxes, or enabling `PublishAllPorts`.
- **Standalone Control Center Admin Console (`apps/admin`, default Vite port `17722`)**:
  - Accessible only to `org_admin` (or `platform_admin`) and read-only `auditor` accounts; regular `member` logins are blocked, and all write actions are automatically stripped for `auditor`.
  - Provides platform overview, user and forced session revocation, workspace/sandbox start & stop, organization providers (masked keys, one-click connectivity test, model discovery & publishing, pricing/member authorization), quota rules and usage/billing dashboards, security policies, proxied runtime data inspection (`/data/harness.db` status, forced session stop, Webhook secret rotation), and audit log search.
- **Independent Sandbox Persistence (`packages/driver-sandbox` / `packages/harness-server`)**:
  - Both cloud sandboxes and local daemons persist conversations, message event streams, Artifacts, and Routines in their own `/data/harness.db` SQLite database, with runtime inspection supported via internal JSON-RPC proxied through the Control Plane gateway.
- **Web & Desktop Clients (`apps/web`, `apps/desktop`)**:
  - Require mandatory Control Center authentication (supporting initial admin bootstrap on first deployment, automatic JWT Access/Refresh renewal, and native `Tauri` persistent Refresh Token storage on desktop).
  - **Web Client (Pure Cloud Sandbox Mode)**: Always connects to persistent cloud sandboxes through the Control Center; custom providers are disallowed, and only organization-managed models dispatched by the Control Center can be used via the `/llm` gateway.
  - **Desktop Client (Pure Local Daemon Mode)**: Completely decoupled from Cloud Sandbox and always runs on the local `harness-server`. After signing in to the Control Center, it can sync and use organization-managed models (proxied through the Control Center gateway) while also supporting local custom providers that connect directly to upstream endpoints from the local daemon without passing through the Control Center.

### Local Control Center Startup

```powershell
# 1. Start the unified Control Plane backend (set $env:CONTROL_PLANE_DB_MODE='pglite' if no external PG is available)
pnpm dev:control-plane

# 2. Start the standalone Control Center Admin Console (http://127.0.0.1:17722)
pnpm dev:admin

# 3. Start the main Web workbench (http://127.0.0.1:17723) or Desktop shell
pnpm dev:web
```

---

## Design Philosophy & References

This project aims to leverage the **LangChain.js** framework to implement engineering best practices for agent systems, and puts **DeepSeek's Super-Agent** design philosophy into practice:

- **LangChain.js & Deep Agents Best Practices**: Built on LangChain.js and Deep Agents (`createDeepAgent`, middleware composition, checkpointing/interrupt-resume, and context telemetry) to deliver reliable, extensible, and observable agent workflows.
  - Official Documentation: [docs.langchain.com](https://docs.langchain.com) | [reference.langchain.com](https://reference.langchain.com)
  - Open Source Repositories: [langchain-ai/langchainjs](https://github.com/langchain-ai/langchainjs) · [langchain-ai/deepagentsjs](https://github.com/langchain-ai/deepagentsjs)
- **DeepSeek Super-Agent Architecture**: Adopts and extends DeepSeek's Super-Agent concepts—combining deterministic domain state machines with a resident Router + isolated per-ticket Worker model, non-blocking parallel multi-tasking, and human-in-the-loop gating.
  - Open Source Repositories & Docs: [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) ([Philosophy](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md)) · [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)

## Contact

For inquiries or collaboration, please reach out to the primary contributor via email: [foreverhuiqiao@gmail.com](mailto:foreverhuiqiao@gmail.com).
