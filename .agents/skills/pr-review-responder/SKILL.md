---
name: pr-review-responder
description: >-
  Sync active autopilot Pull Requests on GitHub: clean up local branches/worktrees for merged
  PRs, automatically address unresolved human review comments by updating the PR branch,
  re-running full-stack verification, pushing follow-up commits, replying in the thread,
  and finally merge remote origin/main into the local main branch.
---

# Tracking Harness PR 状态同步与人工 Review 自动响应 SOP

## 环境与 Worktree 兼容约定
- **Antigravity（主工作区）**：使用 `.worktrees/issue-<NUMBER>`，通过 `scripts/autopilot/env-bootstrap.mjs` 创建与清理 worktree；
- **Claude Code**：使用 `.claude/worktrees/<name>`（启动时若已处于 worktree 中则直接复用当前 `.`；在主工作区启动时优先调用原生 `EnterWorktree` / `ExitWorktree`），**不要**再在 `.worktrees/` 下新建隔离目录或跨边界读写主工作区文件，避免触发工作区权限拦截。可通过 `git rev-parse --git-dir --git-common-dir --show-toplevel` 判断当前是否已在隔离 worktree 中。

## 执行步骤

### 1. 扫描已合入与审批中的 PR
```powershell
python scripts/autopilot/github_cli.py pr-list-active --state merged --label "autopilot::in-review"
python scripts/autopilot/github_cli.py pr-list-active --state open --label "autopilot::in-review"
```

### 2. 清理已合入 PR 的本地资源
对每个 `state === "merged"`（`merged === true`）的 PR：
- 优先从 `head_branch` 匹配 `auto/issue-<NUMBER>-*`（或从 PR 正文的 `Closes #<NUMBER>` 提取 Issue 编号），并通过 `git worktree list --porcelain` 与 `git branch --list "<head_branch>"` 检查是否存在关联的本地 worktree（覆盖 `.worktrees/issue-<NUMBER>` 与 `.claude/worktrees/<name>`）或本地分支：
  - **在主工作区运行（Antigravity / 主工作区 Claude）**：
    ```powershell
    node scripts/autopilot/env-bootstrap.mjs worktree-remove --number <NUMBER> --branch "<head_branch>" --delete-branch
    ```
    若 `git worktree list --porcelain` 中仍存在绑定 `<head_branch>` 的 `.claude/worktrees/<name>`（且非当前 `cwd`），补充执行 `git worktree remove --force "<worktreePath>"`、`git worktree prune` 与 `git branch -D "<head_branch>"` 一并清理。
  - **在独立 Claude worktree（`.claude/worktrees/<name>`）会话内运行**：
    **严禁删除当前正在使用的 `cwd` worktree**；若 `<head_branch>` 未被其他工作区占用，直接执行 `git branch -D "<head_branch>"` 清理本地分支；若残留的外部 worktree 位于当前权限边界之外，跳过跨目录删除并在摘要中说明。

### 3. 检查并响应审批中 PR 的人工 Review 评论
对每个 `state === "open"` 的 PR：
1. 拉取讨论与行级审查线程（含 GraphQL `reviewThreads`、Review 正文与 PR 评论）：
   ```powershell
   python scripts/autopilot/github_cli.py pr-discussions --number <PR_NUMBER>
   ```
2. 筛选出**未解决（`resolved: false`）且最新一条评论作者不是 Bot/当前自动化账号自己**（即人工留下的审查意见）的讨论线程，同时关注 `state === "CHANGES_REQUESTED"` 的 Review 及未回复的人工 PR 顶层评论。
3. 若存在待响应的人工意见（每次运行最多处理 1 个 PR 以保持聚焦）：
   - **准备隔离 worktree（按当前环境选择）**：
     - **Antigravity（主工作区）**：提取对应 Issue 编号（若分支为 `auto/issue-<N>-*` 可直接复用或结合 `Closes #<N>`），通过 `node scripts/autopilot/env-bootstrap.mjs worktree-create --number <ISSUE_NUMBER> --branch "<head_branch>"` 检出对应 PR 分支到 `.worktrees/issue-<ISSUE_NUMBER>`（作为 `<worktreePath>`）；
     - **Claude Code（已处于 `.claude/worktrees/<name>` 会话中）**：直接复用当前目录 `.` 作为 `<worktreePath>`，执行 `git fetch origin "<head_branch>"` 并检出 `git checkout -B "<head_branch>" "origin/<head_branch>"`（若 `<head_branch>` 已被其他 worktree 占用则 `git checkout --detach "origin/<head_branch>"`）；
     - **Claude Code（在主工作区启动且可用 `EnterWorktree`）**：先调用 **`EnterWorktree`** 进入 `.claude/worktrees/<name>` 作为 `<worktreePath>`（不要调用 `env-bootstrap.mjs worktree-create`），再执行上述 `git fetch` 与检出分支命令；
   - **依赖就绪**：若 `<worktreePath>` 下尚无 `node_modules`，执行 `pnpm install --offline`（失败则 `pnpm install`）；
   - **按人工 Review 意见修改代码并补充测试**：
     - 若涉及 `apps/control-plane` 表结构变更，必须在 `apps/control-plane/migrations/` 提供静态 PostgreSQL DDL 脚本（禁用 `PREPARE`/`EXECUTE` 动态 SQL）并兼容 PGlite；
     - 涉及中控后端/管理台/协议变更时，严守 RBAC 不降级（`auditor` 只读与 `member` 拦截）、`AuditService` 留痕与密钥零明文回传底线；若改了 `packages/protocol/src/control-center.ts` 需先重新 `pnpm build` 并核对五端一致；
   - 运行 `node scripts/autopilot/run-fullstack-verify.mjs --mode full --cwd "<worktreePath>"` 完成全栈复验（在 worktree 内运行可传 `--cwd "."`，同样遵守 2 轮熔断；**涉及 `apps/control-plane/migrations/` 或 `packages/protocol/src/control-center.ts` 时严禁跳过完整 `--mode full` 复验**）；
   - 若改动涉及工作台或中控台/登录页面视觉，推送前使用 `read_file` 复核对应的 After 截图，确认无视觉回归；
   - 验证通过后提交增量 commit 并推送（`git push origin "<head_branch>"`；若为 detached HEAD 则 `git push origin "HEAD:<head_branch>"`）；
   - 调用 `github_cli.py pr-reply --number <PR_NUMBER> --thread-id <THREAD_ID> --body "..."` 在对应审查线程回复（若是顶层评论则省略 `--thread-id`），说明改动与复验结果（含截图或单测证据）；
   - **收尾清理 worktree**：
     - **Antigravity**：回到主工作区执行 `node scripts/autopilot/env-bootstrap.mjs worktree-remove --number <ISSUE_NUMBER>`；
     - **Claude Code（本轮通过 `EnterWorktree` 创建）**：确认已提交并推送后，调用 `ExitWorktree` 退出并清理 `.claude/worktrees/<name>` 回到主工作区；
     - **Claude Code（启动时已处于 `.claude/worktrees/<name>` 会话）**：不要删除当前 `cwd`。
4. 若未发现待处理的 Review 意见或已合并分支，继续执行步骤 4 同步本地 `main` 分支。

### 4. 将远程 `main` 合并到本地 `main` 分支
完成上述 PR 清理与 Review 响应任务后，同步远程 `origin/main`：
- **在主工作区执行（Antigravity，或已通过 `ExitWorktree` 回到主工作区的 Claude）**：
  ```powershell
  node scripts/autopilot/env-bootstrap.mjs sync-main
  ```
- **若当前仍处于独立 `.claude/worktrees/<name>` 会话中且无法切换回主工作区**：
  不要在 worktree 内强制执行 `sync-main`（当主工作区正在检出 `main` 时会因分支占用或跨目录权限而失败）；改为执行 `git fetch origin main --prune` 更新远端跟踪引用。若 `git fetch origin main:main` 因主工作区占用 `main` 而无法快进，则在步骤 5 中将 `main_sync_status` 设为 `"skipped"`，并在 `summary` 说明“已更新 `origin/main`，本地主工作区 `main` 需在主工作区同步”。

### 5. 推送飞书群 Review 同步摘要通知（必执行）
在完成 PR 清理、人工 Review 响应（或复验熔断）及 `main` 分支同步后，必须通过飞书群机器人推送本次工作摘要（模板见 [templates/feishu-card.json](./templates/feishu-card.json)，自动校验并保障包含 `"review"` / `"审查"` / `"完成"` / `"issue"` 关键词）：
1. 将本次结果写入**当前工作区根目录下的** `.autopilot-artifacts/feishu-pr-review-responder.json`（UTF-8 编码，使用相对路径避免在 Claude worktree 内触发跨目录写入权限拦截），示例字段：
   ```json
   {
     "status": "responded",
     "pr_number": 18,
     "pr_title": "PR 标题",
     "pr_url": "https://github.com/dingshichen/tracking-harness/pull/18",
     "issue_number": 12,
     "issue_url": "https://github.com/dingshichen/tracking-harness/issues/12",
     "branch": "auto/issue-12-slug",
     "review_reply_summary": "按人工 review 意见调整代码并通过全栈复验，已回复讨论线程",
     "merged_cleaned": ["auto/issue-1-settings-partial-update"],
     "active_prs": [{ "number": 18, "title": "PR 标题", "html_url": "https://github.com/dingshichen/tracking-harness/pull/18" }],
     "main_sync_status": "fast-forwarded",
     "main_after_sha": "7696499d...",
     "summary": "一句话总结本次 PR 清理、review 响应与 main 同步状态"
   }
   ```
   - 若本轮无待响应的人工 Review 意见，`"status"` 设为 `"synced"`；若复验连续 2 轮失败触发熔断，`"status"` 设为 `"blocked"` 并补充 `"error_reason"`。
2. 调用推送脚本并核对输出中 `ok === true`：
   ```powershell
   python scripts/autopilot/feishu_notify.py send --skill pr-review-responder --data-file ".autopilot-artifacts/feishu-pr-review-responder.json"
   ```
3. 最后简明汇报当前在途 PR 列表、本次响应结果、本地 `main` 分支同步状态（`status` 与 `afterSha`）及飞书通知回执（`ok` / `hit_keywords`）并退出。
