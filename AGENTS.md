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

- `pnpm test:watch`：监听模式。根 `vitest.config.ts` 汇总十个项目（含 `packages/superagent-core`、`apps/admin` 与 `apps/control-plane`），不包含桌面壳。测试与源码同放在各项目的 `src/__tests__/`，并按功能/业务域分文件组织，共享夹具与 mock 抽离至 `src/__tests__/helpers/`；新增用例请优先追加至对应领域测试文件或新建独立领域测试文件，避免将无关测试堆入同一大文件造成 PR 冲突。现有套件不需要真实模型凭据或启动 Docker。
- 单文件：`pnpm test packages/protocol/src/__tests__/session-and-rpc.test.ts`。
- 单用例：`pnpm test packages/protocol/src/__tests__/session-and-rpc.test.ts -t 'enforces valid session status transitions'`。

## 本地运行

- `pnpm dev:control-plane` + `pnpm dev:web` + `pnpm dev:admin`：统一中控后端默认端口 `17721`，Web 工作台默认在 `17723`，独立中控管理控制台（`apps/admin`）默认在 `17722`。无外部 PostgreSQL 时可设 `$env:CONTROL_PLANE_DB_MODE='pglite'` 启动中控；网关默认用 `local-process`，不需 Docker，但该模式禁用了浏览器驱动。Web 与桌面端均强制要求接入中控登录（首次部署可通过 `LoginView` / `AdminLoginView` 初始化组织与管理员）。
- `pnpm dev:server`：本地守护进程默认监听 `127.0.0.1:14310`。让 Web 直连它时，在启动 Web 的 PowerShell 中设置 `$env:VITE_HARNESS_URL = 'http://127.0.0.1:14310'`，或在工作台切换服务地址。守护进程的默认工作目录是进程的 `cwd`，经 pnpm 工作区脚本启动时不一定是仓库根目录；需要操作指定目录时，给 `@tracking-harness/harness-server` 的 `dev` 脚本传入 `--workspace <绝对路径>`。
- `pnpm dev:desktop` 只启动桌面渲染器（`15174`）。Windows/macOS 原生壳用 `pnpm --filter @tracking-harness/desktop dev:tauri`；先构建供壳使用的守护进程和渲染器。根构建不执行 Rust 检查，单独用 `pnpm --filter @tracking-harness/desktop build:tauri`。

模型列表初始为空；组织托管模型由管理员在 `apps/admin` 添加并发布，普通成员可在工作台设置中只读使用组织模型或自助添加加密托管于中控的个人 BYOK 供应商（Desktop 端亦支持本地自定义供应商）。`.env.example` 是服务配置参考，Node 服务入口从进程环境读取配置；模型密钥也可通过供应商的 `apiKeyEnv` 引用环境变量。

## 架构与改动入口

- **协议与运行时边界。** `packages/protocol` 定义 Zod RPC 参数、事件信封、中控治理契约（`control-center.ts`）、会话状态机和 `IHarnessDriver`。`packages/harness-core/src/engine/harness-engine.ts` 将模型、MCP 工具、驱动适配器、LangGraph 检查点和中间件装配给 Deep Agents；澄清、审批和浏览器接管通过中断与恢复进入同一会话流程。核心不依赖具体宿主驱动；文件、Shell、浏览器和持久化通过驱动注入。按 `design.md`，优先复用 LangChain / Deep Agents 自带中间件。
- **请求和事件分离。** `packages/harness-server/src/rpc-dispatcher.ts` 校验并分派 JSON-RPC；`server.ts` 提供 HTTP `/rpc`、WebSocket `/ws`、SSE `/events/:sessionId` 和交互终端 `/ws/terminal/:sessionId`。引擎把事件写入驱动的会话事件日志；WS 用 `afterSeq`，SSE 用 `afterSeq` 或 `Last-Event-ID` 回放。新增 RPC 或事件时，从协议追到分派器或事件生产者，再核对客户端消费，包括回放和实时两条路径。
- **客户端与中控共享前端。** Web 和桌面都渲染 `packages/ui` 的 `WorkbenchLayout` 与强制登录 `LoginView`，通过 `IPlatformBridge` 注入原生能力与 `runtimeMode`。`apps/admin` 为独立中控管理控制台（按 `org_admin` / `auditor` / `member` 实施 RBAC 拦截与只读裁剪）。`HarnessRpcClient` 发送 RPC 并按序号重连；Zustand `useHarnessStore` 从会话历史重建状态并归约实时事件，`useHarnessRuntime` 将聊天状态接入 assistant-ui。工作台交互规格见 `desktop-design.md`。
- **统一中控治理、Super-agent Bot 引擎与独立沙箱持久化。** `apps/control-plane` 独占 PostgreSQL/PGlite（组织/用户/RBAC、AES-256-GCM 密钥托管、多协议 `/llm` 透明代理与配额拦截、审计日志与静态 DDL `migrations/`），通过 `X-Harness-Internal-Token` 代理转发工作区 RPC、事件、终端和 noVNC，调度 Cron/Webhook Routines；云端 Bot 采用 `packages/superagent-core` 纯领域引擎（Trigger/Thread/Decision/Ticket/Assignment/Subscription/Outbox）+ 持久 `sa_effects` 副作用队列驱动，按每 Bot 一全局常驻 Router + 每任务工单独立隔离 Worker（`/work/<shortName>`）在 Bot 沙箱中并发运行。本地守护进程（`driver-local`）与沙箱容器（`driver-sandbox`）均独立使用各自的 SQLite `/data/harness.db` 持久化会话与产物，中心数据库凭据不进入沙箱。只有 `SANDBOX_RUNTIME=docker` 才启用 Docker 编排。完整运行拓扑见 `README.md`。

## 样式与主题规范

- **语义变量单一来源。** 界面颜色统一来自 `packages/ui/src/styles/tokens.css` 的语义 CSS 变量（`:root` 与 `.dark`），主题工具函数集中在 `@tracking-harness/ui/theme`。
- **优先使用语义工具类与基础原语。** 通过 `@theme inline` 映射直接编写 Tailwind 语义类名，如 `bg-elevated`、`hover:bg-hover`、`text-fg-secondary`、`border-subtle`、`text-danger`、`bg-danger/10`、`text-on-solid`、`shadow-popover`。常用按钮、输入框、选择器、标签、卡片与开关统一优先复用 `@tracking-harness/ui/primitives`（`Button`、`Input`、`Textarea`、`Select`、`Badge`、`Card`、`Switch`）。
- **禁止硬编码与静态主题内联样式。** 禁止在 `packages/ui/src` 与 `apps/admin/src` 使用 Tailwind 调色板颜色类（如灰阶或色系后缀）、十六进制色值工具类、已注册变量的方括号任意值写法，以及静态语义色/边框/阴影内联 `style={{ color / backgroundColor / border* / boxShadow }}`；上述约束由 `packages/ui/src/__tests__/theme-tokens.test.ts` 自动守卫（仅动态尺寸、坐标、`colorScheme` 与 `RightInspector` 斜线纹理等运行时样式保留内联 `style`）。
- **扩展主题与基础组件。** 新增主题只需在 `tokens.css` 增加一组主题变量块即可生效；开关控件统一复用 `packages/ui/src/primitives/Switch.tsx`。
- **中控操作反馈与全局通知规范。** `apps/admin` 所有操作完成与失败后的瞬态通知统一通过 `AdminToastProvider` / `useAdminToast()` 从界面右下角（`fixed bottom-4 right-4`，避免遮挡各页右上角主操作栏）弹出并垂直堆叠，提供显式关闭按钮；未手动关闭时，`success`/`info` 默认 4 秒、`warn`/`error` 默认 6 秒自动消失，悬停或聚焦暂停倒计时。严禁在页面内容流内堆叠瞬态操作成功横幅（仅一次性敏感凭证复制卡、初始加载失败告警及持久草稿状态条除外）；详细 UI/UX 规范见 `desktop-design.md`。
- **中控台页面设计与去“AI 味”守则。** 修改 `apps/admin` 页面时必须同步遵守 `apps/admin/AGENTS.md`：禁止在表单或展开区块上方重复展示表单已有值；可折叠卡片整行头部可点击展开；列表/卡片右侧操作区固定不换行（多操作收纳进更多菜单）；严禁卡片套卡片、徽章堆砌、动静不分、页底隐藏详情面板、原生 `checkbox` 及单页无意义 `1 / 1` 分页条。

## 界面文案与中文化规范

全产品（`packages/ui`、`apps/web`、`apps/desktop`、`apps/admin` 及直接呈现给用户的默认标题、状态、错误提示与系统通知）**界面文字统一以简体中文为主**，仅保留行业通用专业术语、品牌/协议缩写、命令与快捷键为英文。

1. **允许保留英文的白名单**
   - **产品、品牌与供应商名**：`Tracking Harness`、`OpenAI`、`Anthropic`、`Google Gemini`、`DeepSeek`、`GitHub`、`Playwright`、`Context7`、`LangGraph`、`Docker`、`Vite`、`Mock`、`BYOK`
   - **协议与技术缩写**：`API`、`API Key`、`Base URL`、`URL`、`HTTP` / `HTTPS`、`SSE`、`Stdio`、`Streamable HTTP`、`WebSocket`、`JSON`、`YAML`、`Markdown`、`MCP`、`SSO`、`PKCE`、`RBAC`、`PTY`、`noVNC`、`CLI`、`IME`、`IP`、`USD`
   - **领域通用术语**：`Token`、`Skill` / `SKILL.md`、`AGENTS.md`、`Diff`、`Git`、`Cron`、`Webhook`、`Web`
   - **命令、快捷键、环境变量与技术标识**：斜杠命令（`/new`、`/compact`、`/side`、`/auto`、`/manual`、`/accept_edits`、`/plan`、`/bypass_permissions`、`/routines`；隐式兼容 `/mode`）、快捷键（`Ctrl+K`、`Ctrl+O`、`Ctrl+;`、`Ctrl+Enter`、`Shift+Enter`、`Esc`）、环境变量/字段名（`apiKeyEnv`、`process.env`、`OPENAI_API_KEY`）、模型 ID、工具名/通配符（`execute`、`browser_*`）、文件路径与紧凑单位（`K`/`M`/`B`/`KB`/`MB`/`ms`）。
   - **输入框状态栏双语文案例外**：输入框下方权限模式选择器与推理强度选择器使用「英文 - 中文」双文案展示（如 `Auto - 自动`、`Accept Edits - 自动接受编辑`、`Off - 关闭（快速）` / 触发器 `Off - 关闭`、`High - 高`）；斜杠命令面板及行内芯片的权限指令直接使用上述精简英文命令。其余设置页、中控台（`apps/admin`）、导出与后端提示仍维持纯中文映射口径。
2. **禁止事项**
   - 禁止面向用户的纯英文普通界面文案（按钮、标题、标签、占位符、空态提示、表单校验、Toast、系统通知、`aria-label`、`title`）。
   - 禁止中英双语重复拼写（如 `"总览 Overview"`、`"审计日志 Audit Logs"`、`"前往浏览器登录 (Continue in Browser)"`、`"切换到并排视图 (Split)"`、`"auditor (只读)"`、`"org（组织）"`、`"不支持读图 (Vision)"`）。
   - 禁止在界面直接裸露原始英文枚举值（如 `org_admin`、`auditor`、`member`、`platform_admin`、`active`、`disabled`、`running`、`stopped`、`success`、`denied`、`failed`、`ok`、`quota_rejected`、`summary`/`normal`/`verbose`、`low`/`medium`/`high`/`xhigh`/`max`、`auto`/`manual`/`accept_edits`/`plan`/`bypass_permissions`、`daily`/`monthly`、`personal_byok`）；协议/数据库内部枚举保持不变，展示层必须映射为中文。
   - HTML 根文档统一使用 `<html lang="zh-CN">`，前端日期/时间格式化统一使用 `"zh-CN"` locale（如 `toLocaleString("zh-CN")`、`toLocaleDateString("zh-CN", ...)`）。
3. **跨端统一中文映射口径（`packages/ui` 与 `apps/admin` 必须严格一致）**
   - **角色**：`platform_admin` → `平台管理员`，`org_admin` → `组织管理员`，`auditor` → `审计员（只读）`，`member` → `普通成员`，`user` → `普通用户`。
   - **权限模式**：`auto` → `自动`，`manual` → `手动确认`，`accept_edits` → `自动接受编辑`，`plan` → `规划`，`bypass_permissions` → `跳过权限`；策略锁定后缀 → `（策略已锁定）`。
   - **视图密度**：`summary` → `摘要`，`normal` → `标准`，`verbose` → `详细`。
   - **推理强度**：`off` → `关闭`（下拉首项 `关闭（快速）`），`low` → `低`，`medium` → `中`，`high` → `高`，`xhigh` → `极高`，`max` → `最高`。
   - **上下文分类**：`messages` → `对话消息`，`mcp_tools` → `MCP 工具`，`system_tools` → `系统工具`，`system_prompt` → `系统提示词`，`skills` → `Skills`，`memory_files` → `记忆文件`，`autocompact_buffer` → `自动压缩预留`，`free_space` → `可用空间`。
   - **运行环境与常用模块**：`Local Daemon` → `本地守护进程`，`Cloud Sandbox` → `云端沙箱`，`This computer` → `本机`，`Default Workspace` → `默认工作区`，`Default Organization` → `默认组织`，`Control Center Portal` → `中控门户`，`New` → `新建对话`，`Search` → `搜索`，`Customize` → `自定义`，`Routines` → `例行任务`，`Settings` → `设置`，`Side Chat` → `侧边对话`，`Connectors` → `MCP 连接器`（紧凑位置用 `连接器`），`Plugins` → `插件`，`Diff Review` → `Diff 审查`。
   - **状态标签**：用户 `正常`/`已禁用`；沙箱 `运行中`/`已停止`/`启动中`/`创建中`/`异常`/`未知`；连接 `连接中`/`已连接`/`已断开`；健康 `健康`/`不可达`；审计结果 `成功`/`已拒绝`/`失败`；调用流水 `成功`/`配额超限`/`失败`；配额维度 `组织`/`成员`/`工作区`/`模型`，周期 `每日`/`每月`；计费来源 `组织模型`/`个人 BYOK`/`本地直连`/`Mock`；Super-agent 工单 `待你回答`/`待验收`/`投递异常`/`受阻`/`失败`/`排队中`/`执行中`/`等待中`/`已完成`/`已合并`/`已关闭`/`已放弃`/`已停止`。
4. **文案克制**
   - 界面以自明为先。功能能从按钮、图标或布局本身看出时，不要再加说明、旁白或教学式 tooltip。
   - 工作台跳转中控统一认证是常见模式，用户完全能理解；登录/授权页不要堆叠机制说明、门户地址盒或页脚旁白。
   - 纯图标按钮必须有简短语义化 `aria-label`；`title` 可选，若有只能是短名（可附快捷键），禁止把功能机制写进 tooltip。
   - 空会话可短问候或保持干净，不要用欢迎文案教 `@`、`+` 等已可从输入区看出的操作。
   - 中控管理页不要把 AES-256-GCM、SQLite、RPC 等实现机制写成页面说明书。

## Antigravity Automations

本项目在 Antigravity 中配置了四个定时后台 Automation（`Asia/Shanghai` 时区），分别对应 `.agents/skills/` 下的自动化闭环流程：

- **Tracking Harness QA & UX Audit**（`tracking-harness-qa-audit`，每日 `01:00`、`13:00`，cron：`0 1,13 * * *`）：对应 `.agents/skills/ux-qa-auditor/SKILL.md`。自动执行 `pnpm verify:qa` 全栈回归验证（9 项目 Vitest + 5 服务 E2E）与 8 维度多模态 UX 视觉审计（覆盖对话工作台对标 Claude/Codex 与 `apps/admin` 中控台/认证流对标 Stripe/Linear），双线配额均衡并去重将最多 3 个高价值问题附截图提交至 GitHub Issue。
- **Tracking Harness Issue Solver**（`tracking-harness-issue-solver`，每 4 小时错峰 `02:30`、`06:30`、`10:30`、`14:30`、`18:30`、`22:30`，cron：`30 2,6,10,14,18,22 * * *`）：对应 `.agents/skills/issue-solver/SKILL.md`。从 GitHub 原子认领优先级最高的 1 个 `autopilot::ready` Issue，在隔离 worktree 与分支中完成开发（严守静态 DDL 迁移、RBAC、审计与零明文密钥泄漏红线）、补充回归测试并运行全栈门禁验证，创建带前后对比图与验证矩阵的 GitHub PR 后将 Issue 切为 `autopilot::in-review` 并清理 worktree。
- **Tracking Harness PR Sync & Review**（`tracking-harness-pr-sync`，每日 `09:00`、`15:00`、`21:00`，cron：`0 9,15,21 * * *`）：对应 `.agents/skills/pr-review-responder/SKILL.md`。同步带 `autopilot::in-review` 标签的 GitHub PR 状态，清理已合入 PR 遗留的本地分支与 worktree，在隔离 worktree 中自动响应并修复未解决的人工 Review 评论（同步执行中控与全栈复验）、推送跟进提交与回复，最后将远程 `main` 合并到本地 `main` 分支。
- **Tracking Harness Control Center Security & RBAC Audit**（`tracking-harness-cc-security-audit`，每周日 `04:00`，cron：`0 4 * * 0`）：对应 `.agents/skills/control-center-security-auditor/SKILL.md`。定期对中控系统开展身份会话、RBAC 权限隔离、AES-256-GCM 密钥防泄漏、LLM 配额拦截、静态 DDL 迁移与沙箱内网边界 6 大安全维度专项审计，将高价值可验证缺陷去重提交至 GitHub Issue 并推送飞书通知。
