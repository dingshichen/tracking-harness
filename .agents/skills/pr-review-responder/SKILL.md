---
name: pr-review-responder
description: >-
  Sync active autopilot Pull Requests on GitHub: clean up local branches/worktrees for merged
  PRs, automatically address unresolved human review comments by updating the PR branch,
  re-running full-stack verification, pushing follow-up commits, replying in the thread,
  and finally merge remote origin/main into the local main branch.
---

# Tracking Harness PR 状态同步与人工 Review 自动响应 SOP

## 执行步骤

### 1. 扫描已合入与审批中的 PR
```powershell
python scripts/autopilot/github_cli.py pr-list-active --state merged --label "autopilot::in-review"
python scripts/autopilot/github_cli.py pr-list-active --state open --label "autopilot::in-review"
```

### 2. 清理已合入 PR 的本地资源
对每个 `state === "merged"`（`merged === true`）的 PR：
- 优先从 `head_branch` 匹配 `auto/issue-<NUMBER>-*`（或从 PR 正文的 `Closes #<NUMBER>` 提取 Issue 编号），若本地仍存在 `.worktrees/issue-<NUMBER>` 或本地分支 `head_branch`，运行：
  ```powershell
  node scripts/autopilot/env-bootstrap.mjs worktree-remove --number <NUMBER> --branch "<head_branch>" --delete-branch
  ```

### 3. 检查并响应审批中 PR 的人工 Review 评论
对每个 `state === "open"` 的 PR：
1. 拉取讨论与行级审查线程（含 GraphQL `reviewThreads`、Review 正文与 PR 评论）：
   ```powershell
   python scripts/autopilot/github_cli.py pr-discussions --number <PR_NUMBER>
   ```
2. 筛选出**未解决（`resolved: false`）且最新一条评论作者不是 Bot/当前自动化账号自己**（即人工留下的审查意见）的讨论线程，同时关注 `state === "CHANGES_REQUESTED"` 的 Review 及未回复的人工 PR 顶层评论。
3. 若存在待响应的人工意见（每次运行最多处理 1 个 PR 以保持聚焦）：
   - 提取对应 Issue 编号（若分支为 `auto/issue-<N>-*` 可直接复用或结合 `Closes #<N>`），通过 `worktree-create --number <ISSUE_NUMBER> --branch "<head_branch>"` 检出对应 PR 分支到隔离 worktree；
   - 按人工 Review 意见修改代码并补充测试；
   - 运行 `node scripts/autopilot/run-fullstack-verify.mjs --mode full --cwd "<worktreePath>"` 完成全栈复验（同样遵守 2 轮熔断）；
   - 验证通过后提交增量 commit 并 `git push origin <head_branch>`；
   - 调用 `github_cli.py pr-reply --number <PR_NUMBER> --thread-id <THREAD_ID> --body "..."` 在对应审查线程回复（若是顶层评论则省略 `--thread-id`），说明改动与复验结果；
   - 清理临时 worktree。
4. 若未发现待处理的 Review 意见或已合并分支，继续执行步骤 4 同步本地 `main` 分支。

### 4. 将远程 `main` 合并到本地 `main` 分支
完成上述 PR 清理与 Review 响应任务后，必须将远程 `origin/main` 分支拉取并合并到本地主工作区的 `main` 分支，确保本地 `main` 始终包含最新已合入的 PR 改动：
```powershell
node scripts/autopilot/env-bootstrap.mjs sync-main
```

### 5. 推送飞书群 Review 同步摘要通知（必执行）
在完成 PR 清理、人工 Review 响应（或复验熔断）及 `main` 分支同步后，必须通过飞书群机器人推送本次工作摘要（模板见 [templates/feishu-card.json](./templates/feishu-card.json)，自动校验并保障包含 `"review"` / `"审查"` / `"完成"` / `"issue"` 关键词）：
1. 将本次结果写入主工作区 `.autopilot-artifacts/feishu-pr-review-responder.json`（UTF-8 编码），示例字段：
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
