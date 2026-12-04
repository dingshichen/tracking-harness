# Project Specification: Multi-Platform Agent Harness & Persistent Cloud Bot

## 1. Objective

核心设计原则：
1. **核心解耦**：`harness-core` 必须是 100% 平台无关的纯逻辑引擎，严禁包含任何 Electron/浏览器 DOM 操作或特定操作系统硬编码路径。
2. **驱动隔离**：所有文件读写、Shell 执行、浏览器控制、持久化存储必须通过标准 Driver 接口注入，以实现本地模式（Desktop）与云端沙箱模式（Web Cloud Bot）的无缝切换。
3. **有状态持久化云端沙箱**：云端智能体运行在独立且长期存活的容器沙箱中，支持后台定时任务（Routines）、离线事件流回放，以及遇到验证码/登录阻碍时的远程桌面接管（Human Takeover）。
4. **harness 核心框架**：使用 TypeScript + langchain.js + Deep Agents 实现，要充分应用 langchain + Deep Agents 框架的能力，在开源已有的中间件基础上扩展，如果已有的中间件不支持再进行定制开发。

---

## 2. Monorepo Directory Structure

```text
├── packages/
│   ├── superagent-core/        # Super-agent 纯领域状态机（Trigger/Thread/Decision/Ticket/Assignment/Outbox）
│   ├── protocol/               # 共享通信协议、JSON-RPC/SSE 事件类型、状态机定义
│   ├── harness-core/           # 核心 Agent Loop、Context 压缩、MCP Client、Sub-agent/Bot 编排
│   ├── driver-local/           # 本地宿主机驱动（Local FS、Child Process、SQLite 存储）
│   ├── driver-sandbox/         # 云端沙箱内部驱动（Playwright GUI 浏览器、共享卷 FS、Postgres/Redis）
│   └── harness-server/         # 统一暴露 JSON-RPC / WebSocket / SSE 的守护进程服务
├── apps/
│   ├── desktop/                # 桌面端壳应用（连接本地 Daemon 或远程 Control Plane），windows 和 macOS 使用 Tauri 构建，Linux 使用 Electron 构建
│   ├── web/                    # Web 前端（含对话流、Artifacts 预览、noVNC 远程接管视窗），使用 React + assistant-ui + vite 构建
│   └── control-plane/          # 云端网关：用户路由、沙箱生命周期管理、Cron/Webhook 调度器
└── infra/
    └── sandbox-image/          # 云端沙箱
```

---

## 3. 中控管理控制台交互约定

中控管理控制台（`apps/admin`）及统一中控接口（`apps/control-plane`）的数据列表遵循以下通用约定：

1. **服务端分页与最新优先排序**：所有会持续增长的记录表（如登录设备与会话、用户与组织成员、网关调用流水、联网调用明细、审计事件流及后续新增同类流水/台账表）必须走服务端分页，在数据库查询层应用 `LIMIT`/`OFFSET`（或游标）并默认按时间从新到旧排列；严禁为展示当前页而一次拉取全量记录或在浏览器端全量过滤。
2. **单行搜索与过滤**：搜索框与必要筛选项统一置于表格上方同一行，条件在服务端生效；翻页保留已填条件，更改搜索或筛选条件时自动回到第 1 页。
3. **克制的标题、分页器与空态**：有命中总数时，列表标题写成「共 N 条」并配合底部分页器；无总数时不得把本页条数写进标题，以免造成已见底的错觉。底部分页器收短，仅保留翻页控件与页码，不堆叠「共 N 条」「每页多少」等说明文案；无匹配结果时单行提示「没有匹配的结果」。
4. **配置类小表豁免**：配额规则、安全策略开关等不会持续涨长的配置类小表，不必硬套这套服务端分页。

---

## 4. Super-agent 云端 Bot 架构约定

云端 Bot（私聊 `bot_dm` 与群聊 `group`）遵循「**一个常驻调度者（Router）+ 多个独立工作器（Worker）+ 确定性领域控制面**」架构：

1. **领域与执行分离**：
   - `packages/superagent-core` 不依赖数据库、HTTP 或 LLM，集中封装 `Trigger`、`Thread`、`Decision`、`Ticket`、`Assignment`、`Subscription`、`Outbox` 与 `Policy/Gate` 确定性状态机。
   - `apps/control-plane` 持有 PostgreSQL 权威状态（`sa_*` 表）、持久副作用队列 `sa_effects`（`FOR UPDATE SKIP LOCKED` + generation fencing + 重试上限）和保序发件箱 `sa_outbox`，绝不在中控进程内运行 LLM。
   - Bot 沙箱（`packages/harness-core/src/superagent/` + `packages/harness-server`）维护每个 Bot 的唯一常驻 Router 会话与按工单隔离的独立 Worker 会话（隔离目录 `/work/<shortName>`），Worker 完整复用 Deep Agents 运行时（MCP、Skills、子 Agent、增强文件系统、摘要压缩、产物发射与异步 `bg_start`）。
2. **Router 与 Worker 权责边界**：
   - Router 只拥有路由与对话级工具（`sa_route`、`sa_reply`、`sa_read`、`sa_ticket_*`、`sa_routine_*`、`sa_memory_update`），不直接接触文件系统或 Shell，支持简单问答直答（`answer`）与并行派发多工单（`accept`）。
   - Worker 仅处理所属工单目录与受限资源读取（仅可见所属工单与绑定话题），支持话题内人类跟进快路径直达（无需经 Router）、超出范围时通过 `sa_handback` 退回给 Router、遇到需人类决策事项时经 `sa_report(human_action)` 发出非阻塞 Attention 卡片。
3. **计费与模型分层**：
   - 组织管理员可在 `apps/admin` 分别配置 Bot Worker 执行模型、Router 调度模型（留空默认复用 Worker 模型）及单 Bot 最大并发任务数（`1..16`，默认 `3` + `1` 人类跟进优先槽位）。
   - 每次沙箱回调均独立签发 per-session `ManagedRuntimeContext` 头（Router 归属 Bot 创建者、Worker 归属工单 Mandate 发起人、Routine 归属例行任务创建者），彻底杜绝多会话共享沙箱时的全局 Token 串号。
