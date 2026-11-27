---
name: issue-solver
description: >-
  Claim the highest-priority autopilot::ready GitHub issue (or a specified issue number),
  implement the fix/UX improvement inside an isolated git worktree branch, add regression
  tests, run full-stack verification with before/after visual checks, push the branch, and
  open a GitHub Pull Request with verification evidence.
---

# Tracking Harness Issue 自治开发与全栈验证 SOP

## 安全红线（必须严格遵守）
- **永不直接推送 `main` / `master`**，永不使用 `--force` / `-f`；
- **永不修改主工作区未提交文件**，所有代码改动必须在**独立隔离的 git worktree** 中进行：
  - **Antigravity**：使用 `.worktrees/issue-<number>`（由 `env-bootstrap.mjs` 管理）；
  - **Claude Code**：使用 Claude 原生 `.claude/worktrees/<name>`（复用当前已进入的 worktree 或通过 `EnterWorktree` 创建），禁止在 `.claude/worktrees/` 之外再创建 `.worktrees/issue-<number>` 或跨目录修改主工作区文件，避免触发工作区权限拦截；
- **单 Issue 最多自动修复验证 3 轮**，第 3 轮仍失败必须立即停止并流转到 `autopilot::blocked`；
- 代码注释如填写作者必须为 `ding.shichen`，Commit 遵循 Conventional Commits（`feat:` / `fix:` / `style:` / `refactor:` / `test:` / `perf:` / `docs:`），全程 UTF-8。
- **界面文案中文化规范**：所有新增或修改的面向用户的界面文字（含按钮、标题、标签、占位符、提示、Toast、`aria-label`、`title` 等）必须严格遵守 `AGENTS.md` 中的「界面文案与中文化规范」（简体中文为主，仅保留专业术语、品牌/协议缩写、命令与快捷键为英文，禁止中英双语重复拼写及裸露原始英文枚举值）。

## 中控系统开发与安全红线
1. **数据库迁移规范**：修改 `apps/control-plane` 表结构或字段时，必须在 `apps/control-plane/migrations/` 新增递增编号的静态 PostgreSQL DDL 脚本（**禁止使用 `PREPARE` / `EXECUTE` 动态 SQL**），同步包含回填 SQL，并确保同时兼容外部 PostgreSQL 与本地/E2E 使用的 PGlite。
2. **跨端协议契约**：修改 `packages/protocol/src/control-center.ts` 后，必须重新 `pnpm build` 并核对 `apps/control-plane`、`apps/admin`、`packages/ui`、`apps/web`、`apps/desktop`（含 Tauri `src-tauri/src/lib.rs` 与 Electron `electron/main.ts` / `preload.cts`）五端类型与运行行为一致。
3. **RBAC、审计与密钥底线**：涉及 `/api/admin/*` 或 `apps/admin` 的写操作必须保留 `org_admin`/`platform_admin` 权限校验与 `AuditService` 审计留痕，保障 `auditor` 只读裁剪与 `member` 拦截；严禁在响应、日志、快照或测试输出中泄露明文 API Key、`CONTROL_PLANE_JWT_SECRET`、`CONTROL_PLANE_ENCRYPTION_KEY`、`HARNESS_INTERNAL_TOKEN` 或 Refresh Token。
4. **LLM 网关配额隔离**：改动 `apps/control-plane/src/llm-gateway/llm-proxy.ts` 或 `quota-usage-service.ts` 时，必须维持“组织托管模型受组织配额拦截（HTTP 402）、个人 BYOK 走独立通道豁免组织配额”的边界。

## 执行步骤

### 1. 拉取队列并原子认领 Issue
```powershell
python scripts/autopilot/github_cli.py issue-list --state open --label "autopilot::ready"
```
- 若用户未指定 `--number`，取列表中第一条（已按 `P0 > P1 > P2` + 创建时间排序）。若无待办 Issue，则按 **步骤 6** 发送 `status: "skipped"` 飞书摘要通知后，汇报“队列为空”并正常结束。
- 检查文件锁并认领（Antigravity 使用 `--worker "antigravity-solver"`，Claude Code 可用 `--worker "claude-solver"`）：
  ```powershell
  node scripts/autopilot/env-bootstrap.mjs lock-status
  python scripts/autopilot/github_cli.py issue-claim --number <NUMBER> --worker "antigravity-solver"
  python scripts/autopilot/github_cli.py issue-get --number <NUMBER>
  ```
- 若 `claimed: false`，按 **步骤 6** 发送 `status: "skipped"` 飞书摘要通知后停止退出，防止并发冲突。

### 2. 创建或复用隔离 Worktree 并准备依赖
先检查当前工作目录是否已处于隔离 worktree 中：
```powershell
git rev-parse --git-dir --git-common-dir --show-toplevel
```
- **路径 A — Antigravity（在主工作区运行，无原生 `EnterWorktree` 工具）**：
  ```powershell
  node scripts/autopilot/env-bootstrap.mjs worktree-create --number <NUMBER> --slug "<english-slug>"
  ```
  进入返回的 `worktreePath`（`.worktrees/issue-<NUMBER>`），工作分支为 `auto/issue-<NUMBER>-<english-slug>`。
- **路径 B — Claude Code（兼容 `.claude/worktrees/<name>` 规则）**：
  - **已在 worktree 会话中**（`--git-dir` 与 `--git-common-dir` 指向不同目录，如启动时已位于 `.claude/worktrees/<name>`）：**直接复用当前目录（`.`）作为 `<worktreePath>`**，禁止再运行 `env-bootstrap.mjs worktree-create` 或调用 `EnterWorktree`，也不要访问主工作区文件；
  - **在主工作区启动且可用 `EnterWorktree` 工具**：调用 **`EnterWorktree`** 创建并切入 `.claude/worktrees/<name>`，以其作为 `<worktreePath>`（`.`），**不要**调用 `env-bootstrap.mjs worktree-create`；
  - 进入/确认当前 Claude worktree 后，在其中拉取远端并切换到规范分支：
    ```powershell
    git fetch origin --prune
    git checkout -B "auto/issue-<NUMBER>-<english-slug>" "origin/main"
    ```
    （离线无 `origin/main` 时可基于 `main` 或当前 `HEAD` 创建；若目标分支名已被其他 worktree 占用，可先执行 `git checkout --detach "origin/main"`，步骤 5 推送时改用 `git push -u origin "HEAD:auto/issue-<NUMBER>-<english-slug>"`。）
- **准备依赖（两条路径通用，在 `<worktreePath>` 内执行）**：
  - 若该目录尚无 `node_modules`，执行 `pnpm install --offline`（失败则 `pnpm install`）快速通过 pnpm store 硬链接就绪依赖。
  - 若改动涉及共享包（`packages/protocol` / `harness-core` / `driver-*` / `harness-server`），改动后必须重新 `pnpm build`。

### 3. 分析、实现修复与补充回归测试
1. 仔细研读 Issue 描述、验收标准、关联截图与 `AGENTS.md` 架构约束；
2. 遵循最小必要改动原则实施修复或 UX 精细打磨（若涉及 UI 体验，同时兼顾浅/深双主题与 `1440px` / `1024px` 视口）；
3. **必须补充自动化回归测试**：
   - 中控后端/权限/配额/迁移问题：在 `apps/control-plane/src/__tests__/control-plane.test.ts` 增加集成用例（基于 PGlite）；
   - 中控管理台 UI/RBAC 问题：在 `apps/admin/src/__tests__/admin.test.tsx` 增加组件与权限断言；
   - 工作台登录/BYOK/共享 UI 问题：在 `packages/ui/src/__tests__/ui.test.tsx` 或对应包的 `src/__tests__/` 增加 Vitest 用例；
   - 端到端/视觉交互/RBAC 问题：在 `tests/e2e/ux-audit.mjs`（含场景 16/16b）增加对应断言或遥测校验。

### 4. 全栈复验与视觉自审（最多 3 轮熔断）
在 `<worktreePath>` 上运行全栈强门禁（Antigravity 传入隔离目录路径，处于 Claude worktree 内时传 `--cwd "."`）：
```powershell
node scripts/autopilot/run-fullstack-verify.mjs --mode full --cwd "<worktreePath>"
```
- 核对输出 `reportPath` 对应 `verify-report.json` 中 `ok === true`，全部门禁通过：
  - `pnpm build`
  - `pnpm typecheck`
  - `pnpm test`（覆盖 9 个 Vitest 项目，含 `apps/admin` 与 `apps/control-plane`）
  - `desktop build:tauri (cargo check)` & Electron 产物检查
  - `playwright ux-audit`（含 5 服务联调：local server / PGlite control-plane / web / desktop / admin，零 console/page 错误，零回归警告）
- **多模态 After 视觉自审**：使用 `read_file` 查看 `verify-report.json` 中 `screenshots` 列表里本次新生成的对应场景截图（若修复涉及工作台或中控台/登录/BYOK/RBAC，必须审查对应的 `00-*` / `03-*` / `16*` 等 After 截图；在 Claude worktree 内执行时位于当前 worktree `.autopilot-artifacts/run-.../` 下，无需跨目录读取），确认问题肉眼可见地已修复且未引入新的视觉回归。
- 若前 2 轮失败：分析报错并修复，最多重跑至第 3 轮验证。
- **熔断条件**：若第 3 轮仍失败，执行：
  ```powershell
  python scripts/autopilot/github_cli.py issue-transition --number <NUMBER> --to blocked --comment "连续 3 轮全栈验证未通过，已触发熔断等待人工介入。失败摘要：..."
  ```
  然后按环境清理 worktree（注意**不要**在仍位于某 worktree 目录内时删除自身 `cwd`）：
  - **Antigravity**：在主工作区执行 `node scripts/autopilot/env-bootstrap.mjs worktree-remove --number <NUMBER>`；
  - **Claude Code（本轮通过 `EnterWorktree` 创建）**：调用 `ExitWorktree` 退出并清理 `.claude/worktrees/<name>`；
  - **Claude Code（启动时已处于 `.claude/worktrees/<name>` 会话）**：保留当前目录，不要执行删除自身 `cwd` 的操作。
  随后按 **步骤 6** 发送 `status: "blocked"` 飞书通知并向用户汇报详细根因。

### 5. 提交、推送分支、上传证据并创建 PR
全部验证通过后，在 `<worktreePath>` 内执行：
1. 检查 `git status` 和 `git diff --stat`，还原构建过程附带改动的生成产物行尾（如 `apps/desktop/dist-electron`、`apps/desktop/src-tauri/gen`），仅精准暂存本次真实修改的源码与测试文件；
2. 提交符合规范的 commit（中文清晰描述；若当前为 detached HEAD，推送命令使用 `git push -u origin "HEAD:<branchName>"`）：
   ```powershell
   git add <具体修改的源码与测试文件列表>
   git commit -m "fix: 解决 #<NUMBER> <简明中文说明>"
   git push -u origin <branchName>
   ```
3. 将验证后的 **After 截图**（以及如有必要的 Before 对比图）上传至 GitHub `autopilot-assets` Release：
   ```powershell
   python scripts/autopilot/github_cli.py upload-asset --file "<after截图路径>"
   ```
4. 将 PR 描述文件写入**当前 worktree 根目录下的** `.autopilot-artifacts/pr-<NUMBER>.md`（含 `Closes #<NUMBER>`、改动说明、全栈验证矩阵表格、Before/After 截图对比），创建 PR 并更新 Issue 状态为 `autopilot::in-review`：
   ```powershell
   python scripts/autopilot/github_cli.py pr-create `
     --source-branch "<branchName>" `
     --target-branch "main" `
     --title "<commit 风格标题> (#<NUMBER>)" `
     --body-file ".autopilot-artifacts/pr-<NUMBER>.md" `
     --labels "autopilot::in-review" `
     --issue-number <NUMBER>

   python scripts/autopilot/github_cli.py issue-transition `
     --number <NUMBER> `
     --to in-review `
     --comment "已完成修复与全栈验证，PR 已提交等待审批：<PR_URL>"
   ```
5. 清理隔离 worktree（保留远端分支供 PR 审批）：
   - **Antigravity**：在主工作区执行 `node scripts/autopilot/env-bootstrap.mjs worktree-remove --number <NUMBER>`；
   - **Claude Code（本轮通过 `EnterWorktree` 创建）**：确认已提交并推送后，调用 `ExitWorktree` 退出并清理 `.claude/worktrees/<name>` 回到主工作区（若因 `.autopilot-artifacts` / `node_modules` 残留导致自动清理受阻，回到主工作区后再按需运行 `git worktree remove --force "<worktreePath>"` 与 `git worktree prune`）；
   - **Claude Code（启动时已处于 `.claude/worktrees/<name>` 会话）**：不要删除当前 `cwd`，直接继续执行步骤 6。

### 6. 推送飞书群通知摘要（所有结束分支必执行）
无论本轮以 `in-review`（成功提交 PR）、`blocked`（3 轮验证熔断）还是 `skipped`（队列为空/认领冲突）收尾，退出前均需在**当前工作区根目录**（Antigravity 与 `ExitWorktree` 后的 Claude 为主工作区；仍处于 `.claude/worktrees/<name>` 独立会话中的 Claude 为当前 worktree 根目录）执行飞书群机器人推送（模板见 [templates/feishu-card.json](./templates/feishu-card.json)，自动校验并保障包含 `"issue"` / `"完成"` / `"解决"` / `"代码"` 关键词）：
1. 将本次结果写入当前工作区 `.autopilot-artifacts/feishu-issue-solver.json`（UTF-8 编码，使用相对路径避免跨工作区权限问题与 PowerShell 引号转义问题），示例字段：
   ```json
   {
     "status": "in-review",
     "issue_number": 12,
     "issue_title": "Issue 标题",
     "issue_url": "https://github.com/dingshichen/tracking-harness/issues/12",
     "branch": "auto/issue-12-slug",
     "pr_number": 18,
     "pr_url": "https://github.com/dingshichen/tracking-harness/pull/18",
     "verify_summary": "build / typecheck / test / tauri / ux-audit 全部通过",
     "changes_summary": "代码修复点与新增回归测试说明",
     "files_changed": ["packages/..."],
     "summary": "一句话总结本次处理结果"
   }
   ```
   - `blocked` 分支可补充 `"error_reason"`；`skipped` 分支可仅传 `"status": "skipped"`、`"error_reason"` 与 `"summary"`。
2. 调用推送脚本并核对输出中 `ok === true`：
   ```powershell
   python scripts/autopilot/feishu_notify.py send --skill issue-solver --data-file ".autopilot-artifacts/feishu-issue-solver.json"
   ```
3. 若推送失败，检查网络与报错日志并重试；最终向用户汇报时附上飞书通知回执（`ok` / `hit_keywords`）。
