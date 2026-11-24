---
name: autopilot-cycle
description: >-
  Manually trigger a complete Tracking Harness self-improvement loop (QA & UX audit ->
  GitHub issue filing -> isolated worktree fix & full-stack verification -> GitHub PR)
  or a targeted phase via run_workflow. Use when the user asks to run an autopilot loop
  on demand in chat.
---

# Tracking Harness 手动自循环总控入口

当用户在对话中要求执行一轮或多阶段无人值守闭环时，使用 `run_workflow` 工具执行 [autopilot_loop.py](../../workflows/autopilot_loop.py)。

## 支持的运行模式（`Args.mode`）与焦点（`Args.focus_area`）
- `Args.mode`：
  - `"full-cycle"`（默认）：顺序串联 `QA 巡检提单` → `认领最高优 Issue 隔离开发与全栈验证` → `创建 GitHub PR`；
  - `"qa-only"`：仅执行全栈体检 + 8 维度多模态 UX 审计并去重提交 GitHub Issue；
  - `"solve-issue"`：跳过 QA，直接认领指定 `Args.issue_number`（或队列最高优 Issue）进行开发、全栈验证与创建 PR；
  - `"sync-pr"`：执行 PR 合入清理与人工 Review 评论自动响应（兼容 `"sync-mr"`）；
  - `"security-audit"`：执行中控安全与 RBAC 专项审计（调用 `control-center-security-auditor`）。
- `Args.focus_area`（可选，默认 `"all"`）：
  - `"all"`：工作台 + 中控台双线全覆盖；
  - `"workbench"`：聚焦对话工作台（Web / Desktop）；
  - `"control-center"` / `"admin"`：聚焦中控管理台（`apps/admin`）、中控网关与认证安全（在 `"solve-issue"` 模式下优先认领 `area::admin` / `area::control-plane` / `area::auth-security` Issue）。

## 调用方式示例
```json
{
  "ScriptPath": "d:/Project/private/tracking_harness/.agents/workflows/autopilot_loop.py",
  "Description": "Tracking Harness 全栈 QA -> Issue -> 修复 -> PR 自循环",
  "Args": {
    "mode": "full-cycle",
    "focus_area": "all",
    "max_new_issues": 2
  }
}
```
- 发起中控专项 QA 与修复闭环：
```json
{
  "ScriptPath": "d:/Project/private/tracking_harness/.agents/workflows/autopilot_loop.py",
  "Description": "Tracking Harness 中控系统专项 QA -> 修复 -> PR 自循环",
  "Args": {
    "mode": "full-cycle",
    "focus_area": "control-center",
    "max_new_issues": 3
  }
}
```
- 发起中控安全与 RBAC 专项审计：
```json
{
  "ScriptPath": "d:/Project/private/tracking_harness/.agents/workflows/autopilot_loop.py",
  "Description": "Tracking Harness 中控安全与 RBAC 专项巡检",
  "Args": {
    "mode": "security-audit",
    "max_new_issues": 3
  }
}
```
- 指定修复单个 Issue：
```json
{
  "ScriptPath": "d:/Project/private/tracking_harness/.agents/workflows/autopilot_loop.py",
  "Description": "隔离修复 Tracking Harness GitHub Issue #1",
  "Args": {
    "mode": "solve-issue",
    "issue_number": 1
  }
}
```
