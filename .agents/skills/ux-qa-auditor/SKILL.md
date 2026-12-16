---
name: ux-qa-auditor
description: >-
  Run full-stack verification (build, typecheck, 9-project Vitest, Tauri cargo check,
  Control Plane, Web, Admin Console & Desktop Playwright E2E) and multimodal UX visual
  auditing benchmarked against desktop-design.md, Claude Desktop, OpenAI Codex, and
  enterprise admin consoles (Stripe/Linear), then file deduplicated GitHub issues with
  screenshots. Use during scheduled QA patrols or manual quality/UX audits.
---

# Tracking Harness 全栈 QA 与多模态 UX 巡检 SOP

## 适用场景
- 定时无人值守 QA 巡检（`tracking-harness-qa-audit`）；
- 用户要求“自动测试”“体验审计”“对标 Claude 找体验问题并提 Issue”。

## 执行步骤

### 1. 检查 GitHub 状态与存量阈值
先运行 GitHub 连通性与存量队列检查（绝不直接读取 `.env.autopilot.local`）：
```powershell
python scripts/autopilot/github_cli.py auth-check
python scripts/autopilot/github_cli.py issue-list --state open
```
- 记录当前 `counts.active_backlog`（`ready + in_progress`）与已存在的 `fingerprint` 列表。
- 若 `active_backlog >= 15`：本轮进入**存量保护模式**，仅上报 `priority::P0` 阻断性缺陷，暂缓新增 `P2` 体验打磨单。

### 2. 运行单命令全栈体检与截图采集
```powershell
pnpm verify:qa
```
- 读取输出的 `verify-report.json`（及同目录 `e2e-result.json`）。
- 重点检查：
  - `steps` 中是否有 `build` / `typecheck` / `test`（含 `apps/admin` 与 `apps/control-plane` 共 9 个 Vitest 项目）/ `desktop build:tauri` / `playwright ux-audit` 失败；
  - `serviceLogsTail`（含 `server`、`controlPlane`、`web`、`desktop`、`admin`）是否有异常报错；
  - `e2eSummary` 中的 `consoleErrorsCount`、`pageErrorsCount`、`httpErrorsCount`、`failedRequestsCount`；
  - `16-admin-control-center-console` 与 `16b-admin-rbac-enforcement` 场景是否通过；
  - `uxWarnings`（工作台与中控台水平溢出、主工作区过窄、无障碍缺标签按钮、代码块长行裁切等）。

### 3. 多模态视觉与体验审计（核心环节）
1. 先阅读 [references/ux-rubric.md](./references/ux-rubric.md) 明确 **8 维度评测标准**（工作台 1~7 维度 + 中控台/认证治理第 8 维度）。
2. 若当前会话或工作流指定了 `focus_area`（`all` / `workbench` / `control-center` / `admin`），可按对应焦点加权审查；默认 `all` 需双线全覆盖。
3. 对 `verify-report.json` 中 `screenshots` 列表里的关键 PNG 截图，逐张使用 `read_file` 直接进行视觉检查：
   - **工作台核心组**：`00-web-login-bootstrap.png`、`01-web-light-1440.png`、`02-web-dark-1440.png`、`03-settings-provider-mock.png`、`04-chat-streaming-composer.png`、`05-clarify-card.png`、`06-artifact-and-todo.png`、`07-diff-and-code-workbench.png`、`08-sidechat-and-density.png`、`09-compact-1024.png`、`10-web-control-plane-routines.png`、`11-desktop-renderer-1440.png`；
   - **中控管理台与安全组**：`16a-admin-login.png`、`16b-admin-overview-light.png`、`16c-admin-providers-quotas.png`、`16d-admin-runtime-light.png`、`16e-admin-audit-dark.png`、`16f-admin-compact-1024.png`、`16g-admin-rbac-forbidden.png`。
4. 如需深入验证实时交互（如键盘 Esc 关闭弹窗、悬停态、拖拽布局、无障碍对比度或 LCP 首屏性能），可结合已安装的 **Chrome DevTools** 插件或内置 `browser` 子代理做定点复核。
   - **中控全页长图采集避坑**：当单独对 `apps/admin` 编写临时 Playwright 截图脚本时，1) 路由拦截回调必须先校验 `url.pathname.startsWith("/api/")`（其余路径 `route.continue()`），切勿用宽泛 `**/api/**` 误拦同源 Vite 源码 `/src/api/admin-client.ts`；2) 需临时覆盖 `[data-testid="admin-console-shell"]` 的 `h-screen overflow-hidden` 为 `height: auto; overflow: visible`，避免 `fullPage: true` 截断滚动区下方内容。

### 4. 筛选、配额均衡、上传截图并去重提单
- 按 `P0 > P1 > P2` 排序，本轮最多挑选 **3 个** 最高价值、边界清晰、可独立修复并自动化验收的问题。
- **双线配额均衡原则**：当同一优先级下“对话工作台”与“中控系统/管理台/认证安全”两线均存在候选问题时，原则上优先均衡分配**至少 1 个名额**给中控新模块（`area::admin` / `area::control-plane` / `area::auth-security`），避免新模块长期被旧细节挤占。
- 将关联截图上传至 GitHub Release（`autopilot-assets`）：
  ```powershell
  python scripts/autopilot/github_cli.py upload-asset --file "<截图绝对路径>"
  ```
- 将 Issue 正文写入临时 Markdown 文件（位于 `.autopilot-artifacts/` 下，UTF-8 编码），正文必须包含：
  - **问题现象与对标依据**（工作台对照 `desktop-design.md` / Claude Desktop / OpenAI Codex；中控台与认证流对照 Stripe Dashboard / Linear / OpenAI Admin Platform）
  - **视觉/日志证据**（嵌入上传后的标准 GitHub Markdown 图片链接 `![说明](url)`，多图用标题分节展示；严禁在 GitHub Issue/PR 正文中使用 Antigravity 专属的 ````carousel` 代码块语法）
  - **复现步骤与涉及文件猜测**
  - **验收标准（Acceptance Criteria）**（明确功能断言、视觉改善要点及回归测试要求）
- 调用带指纹去重的创建命令（按模块选用 `area::ui-ux` / `area::web` / `area::desktop` / `area::admin` / `area::control-plane` / `area::auth-security`）：
  ```powershell
  python scripts/autopilot/github_cli.py issue-create `
    --title "[UX][P1] 简洁明确的中文问题标题" `
    --body-file ".autopilot-artifacts/issue-draft.md" `
    --labels "autopilot::ready,priority::P1,area::admin,type::ux" `
    --fingerprint "ux:admin-providers:dark-select-contrast"
  ```

### 5. 推送飞书群 QA & UX 巡检摘要通知（必执行）
完成体检与 GitHub 提单（或去重更新）后，必须通过飞书群机器人推送本轮巡检摘要（模板见 [templates/feishu-card.json](./templates/feishu-card.json)，自动校验并保障包含 `"issue"` / `"测试"` / `"ui"` / `"ux"` / `"检查"` / `"提交"` 关键词）：
1. 将审计结论写入 `.autopilot-artifacts/feishu-ux-qa-auditor.json`（UTF-8 编码），示例字段（门禁与 E2E 指标可通过 `--verify-report` 自动补齐）：
   ```json
   {
     "backlog_count": 3,
     "backlog_mode": "常规模式",
     "ux_review": "8 维度 ui/ux 视觉检查简评（覆盖工作台 + 中控台）",
     "filed_issues": [
       {
         "number": 15,
         "priority": "P1",
         "action": "created",
         "title": "[UX][P1] 问题标题",
         "html_url": "https://github.com/dingshichen/tracking-harness/issues/15"
       }
     ],
     "summary": "一句话总结本轮全栈测试与工作台/中控台 ui/ux 检查结果"
   }
   ```
   - `status` 可省略（脚本根据 `verify_ok` 与 `filed_issues` 自动推断为 `issues-filed` / `passed` / `failed`），也可显式指定。
2. 调用推送脚本（传入步骤 2 产出的 `verify-report.json` 路径自动注入门禁明细与遥测指标）并核对输出中 `ok === true`：
   ```powershell
   python scripts/autopilot/feishu_notify.py send --skill ux-qa-auditor --data-file ".autopilot-artifacts/feishu-ux-qa-auditor.json" --verify-report "<verify-report.json路径>"
   ```

### 6. 输出本轮巡检摘要
汇报以下结构化结果：
- 全栈门禁各步骤通过情况与耗时（含 9 项目 Vitest 与 5 服务 E2E）；
- 8 维度 UX 简评（工作台 1~7 维度 + 中控台/认证安全第 8 维度）；
- 本轮新创建 / 去重追加的 GitHub Issue 编号、标题、优先级与链接；
- 飞书群通知回执（`ok` / `hit_keywords`）。
