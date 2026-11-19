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