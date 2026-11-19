---
name: mr-review-responder
description: >-
  Sync active autopilot Merge Requests on GitLab: clean up local branches/worktrees for merged
  MRs, automatically address unresolved human review comments by updating the MR branch,
  re-running full-stack verification, pushing follow-up commits, replying in the thread,
  and finally merge remote origin/main into the local main branch.
---

# Tracking Harness MR 状态同步与人工 Review 自动响应 SOP

## 执行步骤

### 1. 扫描已合入与审批中的 MR
```powershell
python scripts/autopilot/gitlab_cli.py mr-list-active --state merged --label "autopilot::in-review"
python scripts/autopilot/gitlab_cli.py mr-list-active --state opened --label "autopilot::in-review"
```

### 2. 清理已合入 MR 的本地资源
对每个 `state === "merged"` 且 `source_branch` 匹配 `auto/issue-<IID>-*` 的 MR：
- 若本地仍存在 `.worktrees/issue-<IID>` 或本地分支 `auto/issue-<IID>-*`，运行：
  ```powershell
  node scripts/autopilot/env-bootstrap.mjs worktree-remove --iid <IID> --delete-branch
  ```

### 3. 检查并响应审批中 MR 的人工 Review 评论
对每个 `state === "opened"` 的 MR：
1. 拉取讨论线程：
   ```powershell
   python scripts/autopilot/gitlab_cli.py mr-discussions --iid <MR_IID>
   ```
2. 筛选出**未解决（`resolved: false`）且最新一条评论作者不是 Bot 自己**（即人工留下的审查意见）的讨论线程。
3. 若存在待响应的人工意见（每次运行最多处理 1 个 MR 以保持聚焦）：
   - 用 `worktree-create --iid <ISSUE_IID> --branch "<source_branch>"` 检出对应 MR 分支到隔离 worktree；
   - 按人工 Review 意见修改代码并补充测试；
   - 运行 `node scripts/autopilot/run-fullstack-verify.mjs --mode full --cwd "<worktreePath>"` 完成全栈复验（同样遵守 2 轮熔断）；
   - 验证通过后提交增量 commit 并 `git push origin <source_branch>`；
   - 调用 `gitlab_cli.py mr-reply --iid <MR_IID> --discussion-id <DISC_ID> --body "..."` 回复人工意见并说明改动与复验结果；
   - 清理临时 worktree。
4. 若未发现待处理的 Review 意见或已合并分支，继续执行步骤 4 同步本地 `main` 分支。

### 4. 将远程 `main` 合并到本地 `main` 分支
完成上述 MR 清理与 Review 响应任务后，必须将远程 `origin/main` 分支拉取并合并到本地主工作区的 `main` 分支，确保本地 `main` 始终包含最新已合入的 MR 改动：
```powershell
node scripts/autopilot/env-bootstrap.mjs sync-main
```

### 5. 推送飞书群 Review 同步摘要通知（必执行）
在完成 MR 清理、人工 Review 响应（或复验熔断）及 `main` 分支同步后，必须通过飞书群机器人推送本次工作摘要（模板见 [templates/feishu-card.json](./templates/feishu-card.json)，自动校验并保障包含 `"review"` / `"审查"` / `"完成"` / `"issue"` 关键词）：
1. 将本次结果写入主工作区 `.autopilot-artifacts/feishu-mr-review-responder.json`（UTF-8 编码），示例字段：
   ```json
   {
     "status": "responded",
     "mr_iid": 8,
     "mr_title": "MR 标题",
     "mr_url": "http://.../merge_requests/8",
     "issue_iid": 12,
     "issue_url": "http://.../issues/12",
     "branch": "auto/issue-12-slug",
     "review_reply_summary": "按人工 review 意见调整代码并通过全栈复验，已回复讨论线程",
     "merged_cleaned": ["auto/issue-1-slug"],
     "active_mrs": [{ "iid": 8, "title": "MR 标题", "web_url": "http://..." }],
     "main_sync_status": "updated",
     "main_after_sha": "7696499d...",
     "summary": "一句话总结本次 MR 清理、review 响应与 main 同步状态"
   }
   ```
   - 若本轮无待响应的人工 Review 意见，`"status"` 设为 `"synced"`；若复验连续 2 轮失败触发熔断，`"status"` 设为 `"blocked"` 并补充 `"error_reason"`。
2. 调用推送脚本并核对输出中 `ok === true`：
   ```powershell
   python scripts/autopilot/feishu_notify.py send --skill mr-review-responder --data-file ".autopilot-artifacts/feishu-mr-review-responder.json"
   ```
3. 最后简明汇报当前在途 MR 列表、本次响应结果、本地 `main` 分支同步状态（`status` 与 `afterSha`）及飞书通知回执（`ok` / `hit_keywords`）并退出。
