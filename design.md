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
