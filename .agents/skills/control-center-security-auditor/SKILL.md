---
name: control-center-security-auditor
description: >-
  Run scheduled or on-demand deep security, RBAC, secret hygiene, LLM quota isolation,
  and static DDL migration compliance audits for the Tracking Harness Control Center
  (apps/control-plane, apps/admin, client auth & sandbox isolation), then file deduplicated
  GitHub issues and send Feishu summaries.
---

# Tracking Harness 中控安全与 RBAC 专项巡检 SOP

## 适用场景
- 每周低频无人值守中控安全与 RBAC 专项巡检（`tracking-harness-cc-security-audit`）；
- 手动调用 `autopilot_loop.py` 的 `mode: "security-audit"`；
- 中控后端、管理台、认证流程或密钥/配额逻辑有重大变更后的深度合规复查。

## 安全红线
- **严禁读取、输出或打印** `.env`、`.env.autopilot.local`、或任何 `CONTROL_PLANE_JWT_SECRET` / `CONTROL_PLANE_ENCRYPTION_KEY` / `POSTGRES_URL` / `HARNESS_INTERNAL_TOKEN` / GitHub Token 环境变量；
- 本 Skill **只负责审计、测试验证与 GitHub 提单**，不在主工作区修改业务源码。

## 执行步骤

### 1. 检查 GitHub 连通性与安全存量指纹
```powershell
python scripts/autopilot/github_cli.py auth-check
python scripts/autopilot/github_cli.py issue-list --state open
```
- 记录所有已存在 `fingerprint`（避免重复提交），尤其关注 `sec:*` 与 `bug:admin-rbac:*` 指纹；
- 真实可验证的 `priority::P0` / `priority::P1` 安全或 RBAC 越权问题不受常规 `P2` 体验单存量保护阈值限制。

### 2. 运行中控后端、管理台与安全护栏测试
1. 运行中控后端、管理台与工作台认证相关 Vitest 单测：
   ```powershell
   pnpm test apps/control-plane apps/admin packages/ui
   ```
2. 运行 Autopilot 安全护栏与工具单元测试：
   ```powershell
   python -m unittest discover -s scripts/autopilot/__tests__ -p "test_*.py" -v
   ```
3. 如需端到端验证中控管理台、RBAC 拦截、登录与 BYOK 运行态，执行全栈 QA 校验：
   ```powershell
   pnpm verify:qa
   ```
   - 检查 `verify-report.json` 中 `16-admin-control-center-console`、`16b-admin-rbac-enforcement` 与 `00-web-control-center-login` 场景状态，并使用 `read_file` 审查相关截图（如 `16a-admin-login.png`、`16g-admin-rbac-forbidden.png`）。

### 3. 对照 6 大安全维度开展深度源码与运行态审计
阅读 [references/security-checklist.md](./references/security-checklist.md)，按以下 6 个维度逐项排查高危缺陷：
1. **身份认证与会话吊销**：JWT Access/Refresh 校验、Refresh Token 轮换与吊销、禁用成员/吊销会话即时失效、桌面壳原生安全存储。
2. **RBAC 权限隔离与越权防护**：`admin-routes.ts` 与 `apps/admin` 对 `org_admin` / `platform_admin` / `auditor` / `member` 四类角色的严格隔离，防止 `auditor` 写接口暴露或 `member` 越权访问。
3. **密钥加密托管与零明文泄漏**：`AES-256-GCM` 加密持久化、API 响应/日志/前端状态/沙箱环境变量中绝不回传明文上游 API Key 或系统秘钥。
4. **LLM 网关配额与 BYOK 隔离**：`llm-proxy.ts` 与 `quota-usage-service.ts` 严格拦截组织模型超额调用（HTTP 402），同时保障个人 BYOK 不混用组织密钥或绕过计费审计。
5. **静态 DDL 迁移与审计日志完整性**：`apps/control-plane/migrations/` 仅使用静态 DDL SQL（禁止 `PREPARE EXECUTE`）、兼容 PostgreSQL 与 PGlite；敏感管理操作必须写入 `AuditService`。
6. **沙箱内网隔离与数据边界**：`SANDBOX_RUNTIME=docker` 与 `gateway-proxy-routes.ts` 校验 `X-Harness-Internal-Token`，中心数据库与 Redis 凭据不注入沙箱容器。

### 4. 筛选可验证缺陷并去重提单
- 本轮最多挑选 **3 个** 真实存在、可给出明确源码锚点与可自动化复现/验收标准的最高价值缺陷（`P0 > P1`）；严禁提交基于猜测或无证据的泛泛而谈。
- 如关联 E2E 截图，先上传至 GitHub Release：
  ```powershell
  python scripts/autopilot/github_cli.py upload-asset --file "<截图绝对路径>"
  ```
- 将 Issue 正文写入 `.autopilot-artifacts/security-issue-draft.md`（UTF-8 编码），包含：**安全风险与影响面**、**源码锚点/验证证据**、**复现或攻击路径**、**修复建议与验收标准（含回归测试要求）**。
- 使用 `area::auth-security` / `area::control-plane` / `area::admin` 标签及 `sec:<domain>:<slug>` 指纹去重提单：
  ```powershell
  python scripts/autopilot/github_cli.py issue-create `
    --title "[SEC][P1] 简洁明确的中文安全或 RBAC 缺陷标题" `
    --body-file ".autopilot-artifacts/security-issue-draft.md" `
    --labels "autopilot::ready,priority::P1,area::auth-security,type::bug" `
    --fingerprint "sec:rbac:specific-slug"
  ```

### 5. 推送飞书群中控安全巡检摘要（必执行）
完成审计与提单后，必须推送飞书群机器人通知（模板见 [templates/feishu-card.json](./templates/feishu-card.json)，自动校验包含 `"issue"` / `"测试"` / `"ui"` / `"ux"` / `"检查"` / `"提交"` 关键词）：
1. 将巡检结论写入 `.autopilot-artifacts/feishu-cc-security-auditor.json`（UTF-8 编码）：
   ```json
   {
     "backlog_count": 2,
     "backlog_mode": "安全专项模式",
     "ux_review": "6 大中控安全与 RBAC 维度检查摘要（认证/RBAC/密钥/配额/迁移/沙箱隔离）",
     "filed_issues": [],
     "summary": "一句话总结本轮中控安全测试与 RBAC 审计检查结果"
   }
   ```
2. 调用推送脚本（若运行了 `pnpm verify:qa` 则附带 `--verify-report "<verify-report.json路径>"`）并核对 `ok === true`：
   ```powershell
   python scripts/autopilot/feishu_notify.py send --skill control-center-security-auditor --data-file ".autopilot-artifacts/feishu-cc-security-auditor.json"
   ```

### 6. 输出本轮专项巡检摘要
汇报：测试通过情况、6 维度安全排查结论、新增/去重更新的 GitHub Issue 链接及飞书通知回执。
