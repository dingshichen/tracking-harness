# Tracking Harness 中控安全与 RBAC 专项审计清单

本清单用于指导 `control-center-security-auditor` 对中控系统进行深度、可验证的安全与权限合规检查。每条发现的问题必须附带**精确文件路径、行号或测试复现方式**，拒绝猜测。

---

## 1. 身份认证与会话生命周期
- **核心锚点**：
  - `apps/control-plane/src/auth/auth-service.ts`
  - `apps/control-plane/src/auth/auth-middleware.ts`
  - `apps/control-plane/src/routes/auth-routes.ts`
  - `packages/ui/src/components/LoginView.tsx`、`apps/admin/src/components/AdminLoginView.tsx`
  - `apps/desktop/src-tauri/src/lib.rs`、`apps/desktop/electron/main.ts`、`apps/desktop/electron/preload.cts`
- **检查重点**：
  - `bootstrap` 初始化接口是否在首个组织/管理员创建后严格锁定（不可二次越权注册管理员）；
  - Refresh Token 是否支持轮换与吊销，用户被禁用（`disabled`）或会话被强制吊销后 Access/Refresh 校验及活跃连接是否失效；
  - 密码存储是否使用强哈希加盐、错误提示是否避免泄漏内部栈信息；
  - 桌面端持久化 Refresh Token 是否仅通过受控 IPC/Tauri 命令存取，不向渲染层暴露系统敏感凭据。

## 2. RBAC 权限隔离与管理后台裁剪
- **核心锚点**：
  - `apps/control-plane/src/routes/admin-routes.ts`
  - `apps/control-plane/src/routes/me-routes.ts`
  - `apps/admin/src/App.tsx` 及 `apps/admin/src/components/*.tsx`
- **检查重点**：
  - `/api/admin/*` 所有 GET 查询接口必须至少校验 `assertOrgRole(ctx, ["org_admin", "auditor"])`；所有 POST/PATCH/DELETE 写操作必须严格校验 `assertOrgRole(ctx, ["org_admin"])`；
  - 所有查询和变更必须按 `ctx.activeOrg.id` 做租户/组织边界过滤，防止跨组织越权读写（IDOR）；
  - `apps/admin` 前端必须拦截 `member` 角色（展示 `admin-forbidden-view`），并为 `auditor` 隐藏 `PolicyView` 及所有写操作入口（`canWrite === false`）。

## 3. 密钥加密托管与零明文泄漏
- **核心锚点**：
  - `apps/control-plane/src/db/crypto.ts`
  - `apps/control-plane/src/services/provider-model-service.ts`
  - `packages/ui/src/components/ControlCenterSettingsSection.tsx`
  - `apps/admin/src/components/ProvidersModelsView.tsx`
- **检查重点**：
  - 组织供应商与个人 BYOK 密钥必须经 `AES-256-GCM` 加密后入库；
  - 返回给前端的 Provider DTO 只能含脱敏指纹/掩码（`maskedKey` / `hasApiKey`），严禁出现明文 `apiKey`、`encryptedApiKey` 或加密 IV/Tag；
  - 审计日志、错误响应、Docker 容器环境变量均不得包含明文上游密钥、JWT Secret 或 Encryption Key。

## 4. LLM 透明代理、配额拦截与 BYOK 隔离
- **核心锚点**：
  - `apps/control-plane/src/llm-gateway/llm-proxy.ts`
  - `apps/control-plane/src/llm-gateway/usage-extractor.ts`
  - `apps/control-plane/src/services/quota-usage-service.ts`
- **检查重点**：
  - 组织托管模型调用必须执行月/日费用及 Token 硬性配额检查，超限时返回 `HTTP 402` (`QUOTA_EXCEEDED`)；
  - 个人 BYOK 通道必须核验请求方归属（仅本人可用），豁免组织配额但不得误用组织托管密钥；
  - Token 用量与费用提取同时覆盖流式 SSE 与非流式 JSON 响应，防止绕过记账。

## 5. 静态 DDL 迁移与不可篡改审计日志
- **核心锚点**：
  - `apps/control-plane/migrations/`
  - `apps/control-plane/src/db/client.ts`
  - `apps/control-plane/src/services/audit-service.ts`
- **检查重点**：
  - 迁移脚本必须为纯静态 PostgreSQL DDL（禁止 `PREPARE` / `EXECUTE` 动态 SQL），且能同时在外部 PostgreSQL 与 PGlite 下幂等执行；
  - 用户启停、角色变更、会话吊销、供应商密钥增删改、配额/策略变更、沙箱强停与运行时巡检写操作均需记录 `AuditService` 事件且不可被普通后台接口篡改或删除。

## 6. 沙箱容器隔离与内网代理边界
- **核心锚点**：
  - `apps/control-plane/src/sandbox-manager.ts`
  - `apps/control-plane/src/routes/gateway-proxy-routes.ts`
  - `packages/harness-server/src/server.ts`、`packages/driver-sandbox/`
  - `docker-compose.yml`、`infra/sandbox-image/`
- **检查重点**：
  - `SANDBOX_RUNTIME=docker` 下容器不 `PublishAllPorts`，不注入中心 `POSTGRES_URL` 或 `REDIS_URL`；
  - 网关代理转发至沙箱守护进程须携带内部鉴权头 `X-Harness-Internal-Token`，并核验工作区归属用户/组织权限；
  - `gateway-proxy-routes.ts` 的 HTTP / WS / SSE / Terminal / noVNC 代理入口不得绕过 `requireAuth` 与工作区归属校验。
