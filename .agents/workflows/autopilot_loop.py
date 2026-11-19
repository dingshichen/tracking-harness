"""
Tracking Harness 多 Agent 自循环编排工作流（供 Antigravity run_workflow 工具调用）。
串联阶段：
  1. Phase 1: Full-Stack QA & Multimodal UX Audit (ux-qa-auditor)
  2. Phase 2: Isolated Issue Solving & Full-Stack Verification (issue-solver)
  3. Phase 3: MR Sync & Review Responder (mr-review-responder)

@author ding.shichen
"""

mode = args.get("mode", "full-cycle")
target_iid = args.get("issue_iid")
max_new_issues = int(args.get("max_new_issues", 3))

log(f"启动 Tracking Harness Autopilot Workflow: mode={mode}, target_iid={target_iid}")

qa_result = None
solve_result = None
sync_result = None

if mode in ("full-cycle", "qa-only"):
    phase("Phase 1: Full-Stack QA & UX Audit")
    qa_schema = {
        "type": "object",
        "properties": {
            "verify_ok": {"type": "boolean"},
            "report_path": {"type": "string"},
            "filed_issues": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "iid": {"type": "integer"},
                        "title": {"type": "string"},
                        "action": {"type": "string"},
                        "web_url": {"type": "string"}
                    },
                    "required": ["iid", "title", "action"]
                }
            },
            "summary": {"type": "string"}
        },
        "required": ["verify_ok", "filed_issues", "summary"]
    }
    qa_result = await agent(
        prompt=(
            "请阅读工作区内的 .agents/skills/ux-qa-auditor/SKILL.md 及其 references/ux-rubric.md，"
            f"严格按 SOP 执行一轮全栈测试与多模态 UX 视觉审计（本轮最多新开 {max_new_issues} 个最高价值 Issue），"
            "上传截图证据并使用指纹去重提交到 GitLab，按 SOP 推送飞书群巡检通知，最后通过 finish 返回结构化 JSON 结果。"
        ),
        schema=qa_schema,
        role="UX & Full-Stack QA Auditor",
    )
    log(f"QA 阶段完成: verify_ok={qa_result['verify_ok']}, issues={len(qa_result['filed_issues'])}")

if mode in ("full-cycle", "solve-issue"):
    phase("Phase 2: Isolated Worktree Fix & MR Publish")
    chosen_iid = target_iid
    if not chosen_iid and qa_result and qa_result.get("filed_issues"):
        chosen_iid = qa_result["filed_issues"][0]["iid"]

    iid_clause = (
        f"请优先处理 GitLab Issue #{chosen_iid}。"
        if chosen_iid
        else "请从 GitLab autopilot::ready 队列中自动认领优先级最高的 1 个 Issue。"
    )
    solve_schema = {
        "type": "object",
        "properties": {
            "issue_iid": {"type": "integer"},
            "status": {"type": "string", "enum": ["in-review", "blocked", "skipped"]},
            "branch": {"type": "string"},
            "mr_url": {"type": "string"},
            "summary": {"type": "string"}
        },
        "required": ["status", "summary"]
    }
    solve_result = await agent(
        prompt=(
            "请阅读工作区内的 .agents/skills/issue-solver/SKILL.md，"
            f"{iid_clause}"
            "严格在独立 .worktrees/issue-<iid> 隔离目录内完成修复、补充自动化测试、运行全栈强门禁复验、"
            "自审修复后截图、推送分支并创建 GitLab MR（严禁直推 main），按 SOP 推送飞书群摘要通知，最后通过 finish 返回结果。"
        ),
        schema=solve_schema,
        role="Autonomous Issue Solver",
    )
    log(f"开发阶段完成: status={solve_result['status']}, mr={solve_result.get('mr_url', '')}")

if mode == "sync-mr":
    phase("Phase 3: MR Sync & Review Responder")
    sync_schema = {
        "type": "object",
        "properties": {
            "cleaned_branches": {"type": "array", "items": {"type": "string"}},
            "responded_mrs": {"type": "array", "items": {"type": "integer"}},
            "main_synced": {"type": "boolean"},
            "main_head": {"type": "string"},
            "summary": {"type": "string"}
        },
        "required": ["main_synced", "summary"]
    }
    sync_result = await agent(
        prompt=(
            "请阅读工作区内的 .agents/skills/mr-review-responder/SKILL.md，"
            "同步已合入 MR 并清理本地过期分支/worktree，检查并自动响应审批中 MR 的人工 Review 评论，"
            "完成任务后通过 `node scripts/autopilot/env-bootstrap.mjs sync-main` 将远程 origin/main 合并到本地 main 分支，"
            "按 SOP 推送飞书群摘要通知，最后通过 finish 返回结果。"
        ),
        schema=sync_schema,
        role="MR Review Responder",
    )
    log(f"MR 同步阶段完成: {sync_result['summary']}")

{
    "mode": mode,
    "qa": qa_result,
    "solve": solve_result,
    "sync": sync_result
}
