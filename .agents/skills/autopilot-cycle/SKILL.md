---
name: autopilot-cycle
description: >-
  Manually trigger a complete Tracking Harness self-improvement loop (QA & UX audit ->
  GitLab issue filing -> isolated worktree fix & full-stack verification -> GitLab MR)
  or a targeted phase via run_workflow. Use when the user asks to run an autopilot loop
  on demand in chat.
---

# Tracking Harness 手动自循环总控入口

当用户在对话中要求执行一轮或多阶段无人值守闭环时，使用 `run_workflow` 工具执行 [autopilot_loop.py](../../workflows/autopilot_loop.py)。

## 支持的运行模式（`Args.mode`）
- `"full-cycle"`（默认）：顺序串联 `QA 巡检提单` → `认领最高优 Issue 隔离开发与全栈验证` → `创建 GitLab MR`；
- `"qa-only"`：仅执行全栈体检 + 多模态 UX 审计并去重提交 GitLab Issue；
- `"solve-issue"`：跳过 QA，直接认领指定 `Args.issue_iid`（或队列最高优 Issue）进行开发、全栈验证与创建 MR；
- `"sync-mr"`：执行 MR 合入清理与人工 Review 评论自动响应。

## 调用方式示例
```json
{
  "ScriptPath": "d:/Project/private/tracking_harness/.agents/workflows/autopilot_loop.py",
  "Description": "Tracking Harness 全栈 QA -> Issue -> 修复 -> MR 自循环",
  "Args": {
    "mode": "full-cycle",
    "max_new_issues": 2
  }
}
```
- 指定修复单个 Issue：
```json
{
  "ScriptPath": "d:/Project/private/tracking_harness/.agents/workflows/autopilot_loop.py",
  "Description": "隔离修复 Tracking Harness GitLab Issue #1",
  "Args": {
    "mode": "solve-issue",
    "issue_iid": 1
  }
}
```
