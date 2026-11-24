# AGENTS.md

This file provides guidance to Agent when working with code in this repository.

## 开发命令

在仓库根目录执行。根 `package.json` 要求 Node.js ≥ 22，固定使用 pnpm 10.33.0。

```powershell
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

多数共享包通过 `dist/` 导出，首次安装后先构建；修改共享包后，重新构建再验证依赖它的应用。`@tracking-harness/ui` 则直接导出源码。仓库没有独立 lint 脚本，静态检查用 `pnpm typecheck`。

- `pnpm test:watch`：监听模式。根 `vitest.config.ts` 汇总八个项目，不包含桌面壳。测试与源码同放在各项目的 `src/__tests__/`；现有套件不需要真实模型凭据或启动 Docker。
- 单文件：`pnpm test packages/protocol/src/__tests__/protocol.test.ts`。
- 单用例：`pnpm test packages/protocol/src/__tests__/protocol.test.ts -t 'enforces valid session status transitions'`。

## 本地运行

- `pnpm dev:control-plane` + `pnpm dev:web`：Web 工作台默认在 `15173`，浏览器默认连同主机的网关 `14400`。网关默认用 `local-process`，不需 Docker，但该模式禁用了浏览器驱动。
- `pnpm dev:server`：本地守护进程默认监听 `127.0.0.1:14310`。让 Web 直连它时，在启动 Web 的 PowerShell 中设置 `$env:VITE_HARNESS_URL = 'http://127.0.0.1:14310'`，或在工作台切换服务地址。守护进程的默认工作目录是进程的 `cwd`，经 pnpm 工作区脚本启动时不一定是仓库根目录；需要操作指定目录时，给 `@tracking-harness/harness-server` 的 `dev` 脚本传入 `--workspace <绝对路径>`。
- `pnpm dev:desktop` 只启动桌面渲染器（`15174`）。Windows/macOS 原生壳用 `pnpm --filter @tracking-harness/desktop dev:tauri`，Linux 用 `pnpm --filter @tracking-harness/desktop dev:electron`；先构建供壳使用的守护进程和渲染器。根构建不执行 Rust 检查，单独用 `pnpm --filter @tracking-harness/desktop build:tauri`。

模型列表初始为空；在工作台设置中添加供应商、获取模型并启用所需模型。`.env.example` 是服务配置参考，Node 服务入口从进程环境读取配置；模型密钥也可通过供应商的 `apiKeyEnv` 引用环境变量。

## 架构与改动入口

- **协议与运行时边界。** `packages/protocol` 定义 Zod RPC 参数、事件信封、会话状态机和 `IHarnessDriver`。`packages/harness-core/src/engine/harness-engine.ts` 将模型、MCP 工具、驱动适配器、LangGraph 检查点和中间件装配给 Deep Agents；澄清、审批和浏览器接管通过中断与恢复进入同一会话流程。核心不依赖具体宿主驱动；文件、Shell、浏览器和持久化通过驱动注入。按 `design.md`，优先复用 LangChain / Deep Agents 自带中间件。
- **请求和事件分离。** `packages/harness-server/src/rpc-dispatcher.ts` 校验并分派 JSON-RPC；`server.ts` 提供 HTTP `/rpc`、WebSocket `/ws`、SSE `/events/:sessionId` 和交互终端 `/ws/terminal/:sessionId`。引擎把事件写入驱动的会话事件日志；WS 用 `afterSeq`，SSE 用 `afterSeq` 或 `Last-Event-ID` 回放。新增 RPC 或事件时，从协议追到分派器或事件生产者，再核对客户端消费，包括回放和实时两条路径。
- **客户端共享工作台。** Web 和桌面都渲染 `packages/ui` 的 `WorkbenchLayout`，通过 `IPlatformBridge` 注入原生能力与 `runtimeMode`。Web 端固定为纯云端沙箱模式，不允许添加自定义供应商，只能使用中控下发的组织模型；Desktop 端固定为纯 Local Daemon 模式（与 Cloud Sandbox 解耦），可同步中控组织模型（经中控 `/llm` 网关调用），并支持本地添加自定义供应商直接请求上游。`HarnessRpcClient` 发送 RPC 并按序号重连；Zustand `useHarnessStore` 从会话历史重建状态并归约实时事件，`useHarnessRuntime` 将聊天状态接入 assistant-ui。工作台交互规格见 `desktop-design.md`。
- **本地和云端复用同一守护进程。** 本地使用 `driver-local`（宿主机文件与终端、SQLite）；沙箱模式使用 `driver-sandbox`（持久卷、有头 Playwright、PostgreSQL 检查点及持久化、Redis 事件缓存与实时分发）。`apps/control-plane` 按工作区启动或恢复守护进程，转发 RPC、事件、终端和 noVNC，并调度 Cron/Webhook Routines，不直接执行智能体回合。只有 `SANDBOX_RUNTIME=docker` 才启用 Docker 编排；需要镜像及可从容器访问的 PostgreSQL/Redis。`docker-compose.yml` 提供可独立运行的 `sandbox-default` 和数据库，`infra/sandbox-image` 用 supervisord 启动守护进程与虚拟桌面栈。完整运行拓扑见 `README.md`。

## Antigravity Automations

本项目在 Antigravity 中配置了三个定时后台 Automation（`Asia/Shanghai` 时区），分别对应 `.agents/skills/` 下的自动化闭环流程：

- **Tracking Harness QA & UX Audit**（`tracking-harness-qa-audit`，每日 `01:00`、`13:00`，cron：`0 1,13 * * *`）：对应 `.agents/skills/ux-qa-auditor/SKILL.md`。自动执行 `pnpm verify:qa` 全栈回归验证与多模态 UX 视觉审计（对标 Claude Desktop / OpenAI Codex），去重后将最多 3 个高价值问题附截图提交至 GitHub Issue。
- **Tracking Harness Issue Solver**（`tracking-harness-issue-solver`，每 4 小时错峰 `02:30`、`06:30`、`10:30`、`14:30`、`18:30`、`22:30`，cron：`30 2,6,10,14,18,22 * * *`）：对应 `.agents/skills/issue-solver/SKILL.md`。从 GitHub 原子认领优先级最高的 1 个 `autopilot::ready` Issue，在隔离 worktree 与分支中完成开发、补充回归测试并运行全栈门禁验证，创建带前后对比图与验证矩阵的 GitHub PR 后将 Issue 切为 `autopilot::in-review` 并清理 worktree。
- **Tracking Harness PR Sync & Review**（`tracking-harness-pr-sync`，每日 `09:00`、`15:00`、`21:00`，cron：`0 9,15,21 * * *`）：对应 `.agents/skills/pr-review-responder/SKILL.md`。同步带 `autopilot::in-review` 标签的 GitHub PR 状态，清理已合入 PR 遗留的本地分支与 worktree，在隔离 worktree 中自动响应并修复未解决的人工 Review 评论、推送跟进提交与回复，最后将远程 `main` 合并到本地 `main` 分支。
