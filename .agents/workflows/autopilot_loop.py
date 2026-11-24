"""
Tracking Harness 多 Agent 自循环编排工作流（供 Antigravity run_workflow 工具调用）。
串联阶段：
  1. Phase 1: Full-Stack QA & Multimodal UX Audit (ux-qa-auditor)
  2. Phase 2: Isolated Issue Solving & Full-Stack Verification (issue-solver)
  3. Phase 3: PR Sync & Review Responder (pr-review-responder)
  4. Optional Security Mode: Control Center Security & RBAC Audit (control-center-security-auditor)

@author ding.shichen
"""

mode = args.get("mode", "full-cycle")
if mode == "sync-mr":
    mode = "sync-pr"
focus_area = args.get("focus_area", "all")
if focus_area not in ("all", "workbench", "control-center", "admin"):
    focus_area = "all"
target_number = args.get("issue_number") or args.get("issue_iid")
max_new_issues = int(args.get("max_new_issues", 3))

log(f"启动 Tracking Harness Autopilot Workflow: mode={mode}, focus_area={focus_area}, target_number={target_number}")

qa_result = None
solve_result = None
sync_result = None
security_result = None

if mode in ("full-cycle", "qa-only"):
    phase("Phase 1: Full-Stack QA & UX Audit")
    focus_clause = (
        f"本次重点聚焦领域为 focus_area={focus_area}（all=工作台与中控台双线全覆盖；workbench=对话工作台；control-center/admin=中控管理台与认证治理）。"
    )
    qa_schema = {
        "type": "object",
        "properties": {
            "verify_ok": {"type": "boolean"},
            "report_path": {"type": "string"},
            "areas_covered": {"type": "array", "items": {"type": "string"}},
            "filed_issues": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "number": {"type": "integer"},
                        "title": {"type": "string"},
                        "action": {"type": "string"},
                        "html_url": {"type": "string"}
                    },
                    "required": ["number", "title", "action"]
                }
            },
            "summary": {"type": "string"}
        },
        "required": ["verify_ok", "areas_covered", "filed_issues", "summary"]
    }
    qa_result = await agent(
        prompt=(
            "请阅读工作区内的 .agents/skills/ux-qa-auditor/SKILL.md 及其 references/ux-rubric.md，"
            f"{focus_clause}"
            f"严格按 SOP 执行一轮全栈测试（含 9 项目 Vitest 与 5 服务 E2E）与 8 维度多模态 UX 视觉审计（本轮最多新开 {max_new_issues} 个最高价值 Issue），"
            "上传截图证据并使用指纹去重提交到 GitHub，按 SOP 推送飞书群巡检通知，最后通过 finish 返回结构化 JSON 结果。"
        ),
        schema=qa_schema,
        role="UX & Full-Stack QA Auditor",
    )
    log(f"QA 阶段完成: verify_ok={qa_result['verify_ok']}, areas={qa_result.get('areas_covered', [])}, issues={len(qa_result['filed_issues'])}")

if mode in ("full-cycle", "solve-issue"):
    phase("Phase 2: Isolated Worktree Fix & PR Publish")
    chosen_number = target_number
    if not chosen_number and qa_result and qa_result.get("filed_issues"):
        chosen_number = qa_result["filed_issues"][0]["number"]

    if chosen_number:
        number_clause = f"请优先处理 GitHub Issue #{chosen_number}。"
    elif focus_area in ("control-center", "admin"):
        number_clause = (
            "请从 GitHub autopilot::ready 队列中优先认领带有 area::admin / area::control-plane / area::auth-security 标签且优先级最高的 1 个 Issue；"
            "若中控相关标签暂无待办，则回退认领全队列优先级最高的 1 个 Issue。"
        )
    else:
        number_clause = "请从 GitHub autopilot::ready 队列中自动认领优先级最高的 1 个 Issue。"

    solve_schema = {
        "type": "object",
        "properties": {
            "issue_number": {"type": "integer"},
            "status": {"type": "string", "enum": ["in-review", "blocked", "skipped"]},
            "branch": {"type": "string"},
            "pr_url": {"type": "string"},
            "summary": {"type": "string"}
        },
        "required": ["status", "summary"]
    }
    solve_result = await agent(
        prompt=(
            "请阅读工作区内的 .agents/skills/issue-solver/SKILL.md，"
            f"{number_clause}"
            "严格在独立 .worktrees/issue-<number> 隔离目录内完成修复（严守静态 DDL 迁移、RBAC 与密钥脱敏红线）、补充自动化测试、运行全栈强门禁复验、"
            "自审修复后截图、推送分支并创建 GitHub PR（严禁直推 main），按 SOP 推送飞书群摘要通知，最后通过 finish 返回结果。"
        ),
        schema=solve_schema,
        role="Autonomous Issue Solver",
    )
    log(f"开发阶段完成: status={solve_result['status']}, pr={solve_result.get('pr_url', '')}")

if mode == "sync-pr":
    phase("Phase 3: PR Sync & Review Responder")
    sync_schema = {
        "type": "object",
        "properties": {
            "cleaned_branches": {"type": "array", "items": {"type": "string"}},
            "responded_prs": {"type": "array", "items": {"type": "integer"}},
            "main_synced": {"type": "boolean"},
            "main_head": {"type": "string"},
            "summary": {"type": "string"}
        },
        "required": ["main_synced", "summary"]
    }
    sync_result = await agent(
        prompt=(
            "请阅读工作区内的 .agents/skills/pr-review-responder/SKILL.md，"
            "同步已合入 PR 并清理本地过期分支/worktree，检查并自动响应审批中 PR 的人工 Review 评论，"
            "完成任务后通过 `node scripts/autopilot/env-bootstrap.mjs sync-main` 将远程 origin/main 合并到本地 main 分支，"
            "按 SOP 推送飞书群摘要通知，最后通过 finish 返回结果。"
        ),
        schema=sync_schema,
        role="PR Review Responder",
    )
    log(f"PR 同步阶段完成: {sync_result['summary']}")

if mode == "security-audit":
    phase("Control Center Security & RBAC Audit")
    security_schema = {
        "type": "object",
        "properties": {
            "tests_ok": {"type": "boolean"},
            "filed_issues": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "number": {"type": "integer"},
                        "title": {"type": "string"},
                        "action": {"type": "string"},
                        "html_url": {"type": "string"}
                    },
                    "required": ["number", "title", "action"]
                }
            },
            "summary": {"type": "string"}
        },
        "required": ["tests_ok", "filed_issues", "summary"]
    }
    security_result = await agent(
        prompt=(
            "请阅读工作区内的 .agents/skills/control-center-security-auditor/SKILL.md 与 references/security-checklist.md，"
            f"严格按 SOP 执行一轮中控安全与 RBAC 专项巡检（本轮最多新开 {max_new_issues} 个高价值可验证缺陷 Issue），"
            "运行中控后端/管理台/护栏测试并按需运行全栈校验，去重提交 GitHub Issues 并推送飞书通知，最后通过 finish 返回结构化 JSON 结果。"
        ),
        schema=security_schema,
        role="Control Center Security Auditor",
    )
    log(f"中控安全审计完成: tests_ok={security_result['tests_ok']}, issues={len(security_result['filed_issues'])}")

{
    "mode": mode,
    "focus_area": focus_area,
    "qa": qa_result,
    "solve": solve_result,
    "sync": sync_result,
    "security": security_result
}
