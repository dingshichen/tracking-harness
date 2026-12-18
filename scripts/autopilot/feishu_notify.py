#!/usr/bin/env python3
"""
Tracking Harness Autopilot 飞书群机器人通知推送工具。
零第三方依赖（仅用 Python 3.13 标准库），支持：
- 读取 .agents/skills/<skill>/templates/feishu-card.json 单一模板配置
- 结构化数据预处理与条件区块渲染（兼容直接读取 verify-report.json）
- 严格区分大小写的本地关键词校验与自动兜底补齐（杜绝 19024 Key Words Not Found）
- 飞书请求体字节上限保护（<= 16KB UTF-8）
- 网络抖动重试与卡片格式异常自动降级纯文本重发（保障送达率）

@author ding.shichen
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

# 确保 Windows 下 stdout/stderr 始终使用 UTF-8
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

SUPPORTED_SKILLS: tuple[str, ...] = (
    "issue-solver",
    "pr-review-responder",
    "ux-qa-auditor",
    "control-center-security-auditor",
)

MAX_PAYLOAD_BYTES = 16384
DEFAULT_TIMEOUT_SECONDS = 15.0
DEFAULT_RETRIES = 3

TOKEN_RE = re.compile(r"\{\{#([a-zA-Z0-9_]+)\}\}(.*?)\{\{/\1\}\}|\{\{([a-zA-Z0-9_]+)\}\}", re.DOTALL)
FONT_TAG_RE = re.compile(r"</?font(?:\s+[^>]*)?>", re.IGNORECASE)
ACTION_LABELS = {
    "created": "新建",
    "deduplicated": "去重追加",
    "updated": "更新",
}


def find_repo_root() -> Path:
    """向上查找仓库根目录（兼容在 git worktree 内执行）。"""
    env_root = os.environ.get("AUTOPILOT_REPO_ROOT")
    if env_root:
        return Path(env_root).resolve()

    cur = Path.cwd().resolve()
    for candidate in (cur, *cur.parents):
        if (candidate / ".agents" / "skills").is_dir():
            return candidate

    for candidate in (cur, *cur.parents):
        git_marker = candidate / ".git"
        if git_marker.is_file():
            try:
                raw = git_marker.read_text(encoding="utf-8").strip()
                if raw.startswith("gitdir:"):
                    gitdir = Path(raw.split(":", 1)[1].strip())
                    if not gitdir.is_absolute():
                        gitdir = (candidate / gitdir).resolve()
                    main_repo = gitdir.parent.parent.parent
                    if (main_repo / ".agents" / "skills").is_dir():
                        return main_repo
            except OSError:
                pass
    return Path(__file__).resolve().parents[2]


def get_template_path(repo_root: Path, skill: str) -> Path:
    return repo_root / ".agents" / "skills" / skill / "templates" / "feishu-card.json"


def load_template(repo_root: Path, skill: str) -> dict[str, Any]:
    """加载并校验指定 skill 的飞书通知模板。"""
    if skill not in SUPPORTED_SKILLS:
        raise ValueError(f"不支持的 skill: {skill}，可选值: {', '.join(SUPPORTED_SKILLS)}")

    tpl_path = get_template_path(repo_root, skill)
    if not tpl_path.is_file():
        raise FileNotFoundError(f"未找到模板文件: {tpl_path}")

    tpl = json.loads(tpl_path.read_text(encoding="utf-8-sig"))
    for key in ("webhook_url", "required_keywords", "statuses", "card_template", "body_sections"):
        if key not in tpl:
            raise ValueError(f"模板文件缺少必填字段 '{key}': {tpl_path}")
    return tpl


def mask_webhook_url(url: str) -> str:
    """对 Webhook URL 尾部 Token 脱敏以便在日志中安全展示。"""
    parts = url.rstrip("/").rsplit("/", 1)
    if len(parts) != 2 or len(parts[1]) <= 8:
        return url
    token = parts[1]
    return f"{parts[0]}/{token[:4]}...{token[-4:]}"


def format_link(label: str, url: str | None) -> str:
    """构造安全的 lark_md 超链接；仅当 URL 为 http(s) 时生成可点击链接。"""
    clean_label = str(label or "").strip()
    clean_url = str(url or "").strip()
    if not clean_label:
        return clean_url
    if clean_url.startswith(("http://", "https://")):
        escaped = clean_label.replace("[", "(").replace("]", ")")
        return f"[{escaped}]({clean_url})"
    return clean_label


def format_ref_display(prefix: str, iid: Any, title: Any, url: str | None) -> str:
    """统一格式化 Issue (#12) 或 PR (#8) 的引用文本与超链接。"""
    parts: list[str] = []
    if iid not in (None, "", 0):
        parts.append(f"{prefix}{iid}")
    if title:
        parts.append(str(title).strip())
    label = " ".join(parts)
    if not label and url:
        label = "查看详情"
    return format_link(label, url) if label else ""


def format_list_items(
    items: Any,
    formatter: Callable[[Any], str],
    empty_text: str = "",
    max_items: int = 10,
) -> str:
    """将列表数据统一格式化为带项目符号的多行文本，并限制最大展示条数。"""
    if isinstance(items, str):
        return items.strip() or empty_text
    if not isinstance(items, list):
        return empty_text
    cleaned = [formatter(item) for item in items if item not in (None, "")]
    cleaned = [line for line in cleaned if line]
    if not cleaned:
        return empty_text
    visible = cleaned[:max_items]
    lines = [f"• {line}" for line in visible]
    if len(cleaned) > max_items:
        lines.append(f"• … 等共 {len(cleaned)} 项")
    return "\n".join(lines)


def format_steps_summary(steps: Any) -> str:
    """将 verify-report.json 的 steps 列表或字符串格式化为门禁摘要文本。"""
    if isinstance(steps, str):
        return steps.strip()
    if not isinstance(steps, list):
        return ""
    lines: list[str] = []
    for step in steps:
        if not isinstance(step, dict):
            lines.append(f"• {step}")
            continue
        name = str(step.get("name") or "unknown")
        if step.get("skipped"):
            mark = "⏭"
            state_txt = "跳过"
        elif step.get("ok"):
            mark = "✅"
            state_txt = "通过"
        else:
            mark = "❌"
            state_txt = f"失败(exit={step.get('exitCode', -1)})"
        duration_ms = step.get("durationMs")
        dur_txt = f" ({duration_ms / 1000:.1f}s)" if isinstance(duration_ms, (int, float)) else ""
        lines.append(f"• {mark} `{name}`：{state_txt}{dur_txt}")
    return "\n".join(lines)


def format_e2e_summary(e2e_summary: Any, ux_warnings: Any = None) -> str:
    """格式化 E2E 遥测统计。"""
    if isinstance(e2e_summary, str):
        return e2e_summary.strip()
    if not isinstance(e2e_summary, dict):
        return ""
    console_cnt = e2e_summary.get("consoleErrorsCount", 0)
    page_cnt = e2e_summary.get("pageErrorsCount", 0)
    http_cnt = e2e_summary.get("httpErrorsCount", 0)
    failed_req = e2e_summary.get("failedRequestsCount", 0)
    warn_cnt = e2e_summary.get("uxWarningsCount")
    if warn_cnt is None:
        warn_cnt = len(ux_warnings) if isinstance(ux_warnings, list) else 0
    return (
        f"consoleErrors={console_cnt} · pageErrors={page_cnt} · "
        f"httpErrors={http_cnt} · failedRequests={failed_req} · uxWarnings={warn_cnt}"
    )


def merge_verify_report(data: dict[str, Any], report_path: Path) -> dict[str, Any]:
    """从 verify-report.json 补充尚未显式指定的门禁字段。"""
    if not report_path.is_file():
        raise FileNotFoundError(f"未找到验证报告文件: {report_path}")
    report = json.loads(report_path.read_text(encoding="utf-8-sig"))
    merged = dict(data)
    if "verify_ok" not in merged and "ok" in report:
        merged["verify_ok"] = bool(report["ok"])
    if "gates_summary" not in merged and report.get("steps"):
        merged["gates_summary"] = report["steps"]
    if "verify_summary" not in merged and report.get("steps"):
        step_parts = []
        for s in report["steps"]:
            if not isinstance(s, dict):
                continue
            icon = "⏭" if s.get("skipped") else ("✅" if s.get("ok") else "❌")
            step_parts.append(f"{icon}{s.get('name', 'step')}")
        merged["verify_summary"] = " / ".join(step_parts)
    if "e2e_summary" not in merged and report.get("e2eSummary") is not None:
        e2e_obj = dict(report["e2eSummary"])
        if "uxWarningsCount" not in e2e_obj and isinstance(report.get("uxWarnings"), list):
            e2e_obj["uxWarningsCount"] = len(report["uxWarnings"])
        merged["e2e_summary"] = e2e_obj
    return merged


def _normalize_issue_solver(data: dict[str, Any]) -> dict[str, Any]:
    out = dict(data)
    issue_num = out.get("issue_number") if out.get("issue_number") is not None else out.get("issue_iid")
    pr_num = out.get("pr_number") if out.get("pr_number") is not None else out.get("mr_iid")
    pr_url = out.get("pr_url") or out.get("mr_url")

    if issue_num is not None:
        out["issue_number"] = issue_num
        out["issue_iid"] = issue_num
    if pr_num is not None:
        out["pr_number"] = pr_num
        out["mr_iid"] = pr_num
    if pr_url:
        out["pr_url"] = pr_url

    if not out.get("status"):
        if out.get("verify_ok") is False:
            out["status"] = "blocked"
        elif not issue_num and out.get("error_reason"):
            out["status"] = "skipped"
        else:
            out["status"] = "in-review"

    out["issue_display"] = out.get("issue_display") or format_ref_display(
        "#", issue_num, out.get("issue_title"), out.get("issue_url")
    )
    pr_display = out.get("pr_display") or out.get("mr_display")
    if not pr_display and (pr_url or pr_num):
        pr_label = f"#{pr_num} 查看 Pull Request" if pr_num else "查看 Pull Request"
        pr_display = format_link(pr_label, pr_url)
    if pr_display:
        out["pr_display"] = pr_display
        out["mr_display"] = pr_display

    if not out.get("files_changed_text") and out.get("files_changed") is not None:
        out["files_changed_text"] = format_list_items(
            out.get("files_changed"),
            lambda p: f"`{p}`",
            max_items=10,
        )
    if not out.get("verify_summary") and "verify_ok" in out:
        out["verify_summary"] = "全栈验证通过" if out["verify_ok"] else "全栈验证未通过"
    return out


def _normalize_pr_review_responder(data: dict[str, Any]) -> dict[str, Any]:
    out = dict(data)
    pr_num = out.get("pr_number") if out.get("pr_number") is not None else out.get("mr_iid")
    pr_title = out.get("pr_title") or out.get("mr_title")
    pr_url = out.get("pr_url") or out.get("mr_url")
    issue_num = out.get("issue_number") if out.get("issue_number") is not None else out.get("issue_iid")

    if pr_num is not None:
        out["pr_number"] = pr_num
        out["mr_iid"] = pr_num
    if issue_num is not None:
        out["issue_number"] = issue_num
        out["issue_iid"] = issue_num

    responded = out.get("responded_prs") or out.get("responded_mrs")
    if not out.get("status"):
        if out.get("verify_ok") is False or out.get("blocked"):
            out["status"] = "blocked"
        elif pr_num or out.get("review_reply_summary") or responded:
            out["status"] = "responded"
        else:
            out["status"] = "synced"

    pr_display = out.get("pr_display") or out.get("mr_display") or format_ref_display("#", pr_num, pr_title, pr_url)
    if pr_display:
        out["pr_display"] = pr_display
        out["mr_display"] = pr_display
    out["issue_display"] = out.get("issue_display") or format_ref_display(
        "#", issue_num, out.get("issue_title"), out.get("issue_url")
    )

    if not out.get("merged_cleaned_text") and "merged_cleaned" in out:
        out["merged_cleaned_text"] = format_list_items(
            out.get("merged_cleaned"),
            lambda item: (
                f"#{item.get('pr_number') or item.get('mr_iid')} `{item.get('branch', '')}`".strip()
                if isinstance(item, dict)
                else f"`{item}`"
            ),
            empty_text="无已合入待清理分支",
            max_items=8,
        )

    active_list = out.get("active_prs") if "active_prs" in out else out.get("active_mrs")
    active_count = out.get("active_prs_count") if out.get("active_prs_count") is not None else out.get("active_mrs_count")
    if not out.get("active_prs_text") and not out.get("active_mrs_text"):
        active_text = ""
        if active_list is not None:
            if isinstance(active_list, int):
                active_text = f"当前共 {active_list} 个审批中 PR"
            else:
                active_text = format_list_items(
                    active_list,
                    lambda m: (
                        format_ref_display(
                            "#",
                            m.get("number") if m.get("number") is not None else m.get("iid"),
                            m.get("title"),
                            m.get("html_url") or m.get("web_url") or m.get("url"),
                        )
                        if isinstance(m, dict)
                        else str(m)
                    ),
                    empty_text="暂无审批中 PR",
                    max_items=8,
                )
        elif active_count is not None:
            active_text = f"当前共 {active_count} 个审批中 PR"
        if active_text:
            out["active_prs_text"] = active_text
            out["active_mrs_text"] = active_text

    if not out.get("main_sync_display"):
        sync_status = str(out.get("main_sync_status") or "").strip()
        after_sha = str(out.get("main_after_sha") or "").strip()
        short_sha = f"`{after_sha[:8]}`" if after_sha else ""
        if sync_status and short_sha:
            out["main_sync_display"] = f"{sync_status} (HEAD {short_sha})"
        else:
            out["main_sync_display"] = sync_status or short_sha
    return out


def _format_filed_issue(item: Any) -> str:
    if not isinstance(item, dict):
        return str(item)
    num = item.get("number") if item.get("number") is not None else item.get("iid")
    title = str(item.get("title") or "").strip()
    url = item.get("html_url") or item.get("web_url") or item.get("url")
    priority = str(item.get("priority") or "").strip()
    action_raw = str(item.get("action") or "").strip().lower()
    action_cn = ACTION_LABELS.get(action_raw, action_raw)

    tags = "".join(f"[{tag}]" for tag in (priority, action_cn) if tag)
    ref = format_link(f"#{num}" if num else "issue", url)
    return " ".join(part for part in (ref, tags, title) if part)


def _normalize_ux_qa_auditor(data: dict[str, Any]) -> dict[str, Any]:
    out = dict(data)
    filed_issues = out.get("filed_issues")
    has_filed = bool(filed_issues) if isinstance(filed_issues, list) else bool(filed_issues)

    if not out.get("status"):
        if out.get("verify_ok") is False:
            out["status"] = "failed"
        elif has_filed:
            out["status"] = "issues-filed"
        else:
            out["status"] = "passed"

    if not out.get("verify_result_text") and "verify_ok" in out:
        out["verify_result_text"] = (
            "<font color='green'>全部门禁通过</font>"
            if out["verify_ok"]
            else "<font color='red'>存在失败门禁</font>"
        )

    if not out.get("backlog_display"):
        cnt = out.get("backlog_count")
        mode_txt = str(out.get("backlog_mode") or "").strip()
        if cnt is not None and mode_txt:
            out["backlog_display"] = f"{cnt} 个待办（{mode_txt}）"
        elif cnt is not None:
            out["backlog_display"] = f"{cnt} 个待办"
        elif mode_txt:
            out["backlog_display"] = mode_txt

    if not out.get("gates_summary_text") and out.get("gates_summary") is not None:
        out["gates_summary_text"] = format_steps_summary(out["gates_summary"])

    if not out.get("e2e_summary_text") and out.get("e2e_summary") is not None:
        out["e2e_summary_text"] = format_e2e_summary(out["e2e_summary"], out.get("ux_warnings"))

    if not out.get("filed_issues_text") and "filed_issues" in out:
        out["filed_issues_text"] = format_list_items(
            out["filed_issues"],
            _format_filed_issue,
            empty_text="本轮未新建或追加 issue",
            max_items=8,
        )
    return out


SKILL_NORMALIZERS: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {
    "issue-solver": _normalize_issue_solver,
    "pr-review-responder": _normalize_pr_review_responder,
    "ux-qa-auditor": _normalize_ux_qa_auditor,
    "control-center-security-auditor": _normalize_ux_qa_auditor,
}


def render_template_string(text: str, ctx: dict[str, Any], *, strip_result: bool = False) -> str:
    """单遍展开条件块 {{#key}}...{{/key}} 与变量占位符 {{key}}，避免二次解析用户内容中的大括号。"""
    def _replace_token(match: re.Match[str]) -> str:
        block_key = match.group(1)
        if block_key is not None:
            val = ctx.get(block_key)
            if val is None or val == "" or val == [] or val == {}:
                return ""
            return render_template_string(match.group(2), ctx, strip_result=False)
        var_key = match.group(3)
        val = ctx.get(var_key)
        return "" if val is None else str(val)

    rendered = TOKEN_RE.sub(_replace_token, text)
    return rendered.strip() if strip_result else rendered


def apply_context_to_structure(node: Any, ctx: dict[str, Any]) -> Any:
    """递归将模板节点中的占位符替换为实际值。"""
    if isinstance(node, str):
        return render_template_string(node, ctx, strip_result=True)
    if isinstance(node, list):
        return [apply_context_to_structure(item, ctx) for item in node]
    if isinstance(node, dict):
        return {k: apply_context_to_structure(v, ctx) for k, v in node.items()}
    return node


def extract_visible_text(payload: dict[str, Any]) -> str:
    """抽取飞书消息载荷中的所有可见文本，用于严格关键词匹配检查。"""
    msg_type = payload.get("msg_type")
    if msg_type == "text":
        return str((payload.get("content") or {}).get("text") or "")

    card = payload.get("card") or {}
    parts: list[str] = []
    title_obj = (card.get("header") or {}).get("title") or {}
    if title_obj.get("content"):
        parts.append(str(title_obj["content"]))

    for el in card.get("elements") or []:
        if not isinstance(el, dict):
            continue
        if isinstance(el.get("text"), dict) and el["text"].get("content"):
            parts.append(str(el["text"]["content"]))
        for sub in el.get("elements") or []:
            if isinstance(sub, dict) and sub.get("content"):
                parts.append(str(sub["content"]))
    return "\n".join(parts)


def find_matched_keywords(text: str, required_keywords: list[str]) -> list[str]:
    """按飞书规则执行严格区分大小写的关键词匹配。"""
    return [kw for kw in required_keywords if kw and kw in text]


def ensure_keywords_in_payload(
    payload: dict[str, Any],
    required_keywords: list[str],
) -> tuple[dict[str, Any], list[str]]:
    """确保消息可见文本中至少包含一个预设关键词，未命中时自动补齐兜底标识。"""
    out = copy.deepcopy(payload)
    visible = extract_visible_text(out)
    matched = find_matched_keywords(visible, required_keywords)
    if matched or not required_keywords:
        return out, matched

    fallback_tag = f"\n\n[Autopilot 通知关键词: {required_keywords[0]}]"
    if out.get("msg_type") == "text":
        content = out.setdefault("content", {})
        content["text"] = f"{content.get('text', '')}{fallback_tag}".strip()
    else:
        elements = out.setdefault("card", {}).setdefault("elements", [])
        injected = False
        for el in elements:
            if isinstance(el, dict) and el.get("tag") == "div" and isinstance(el.get("text"), dict):
                el["text"]["content"] = f"{el['text'].get('content', '')}{fallback_tag}".strip()
                injected = True
                break
        if not injected:
            elements.insert(0, {"tag": "div", "text": {"tag": "lark_md", "content": fallback_tag.strip()}})

    matched = find_matched_keywords(extract_visible_text(out), required_keywords)
    return out, matched


def _truncate_main_body(payload: dict[str, Any], limit_chars: int, suffix: str) -> dict[str, Any]:
    out = copy.deepcopy(payload)
    if out.get("msg_type") == "text":
        text = str((out.get("content") or {}).get("text") or "")
        out.setdefault("content", {})["text"] = f"{text[:limit_chars].rstrip()}{suffix}"
        return out

    for el in out.get("card", {}).get("elements") or []:
        if isinstance(el, dict) and el.get("tag") == "div" and isinstance(el.get("text"), dict):
            content = str(el["text"].get("content") or "")
            el["text"]["content"] = f"{content[:limit_chars].rstrip()}{suffix}"
            break
    return out


def enforce_payload_size_limit(
    payload: dict[str, Any],
    required_keywords: list[str],
    max_bytes: int = MAX_PAYLOAD_BYTES,
) -> dict[str, Any]:
    """保证序列化后的 UTF-8 JSON 体积不超过飞书上限，并在截断后继续维持关键词命中。"""
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    if len(encoded) <= max_bytes:
        return payload

    suffix = "\n\n…（摘要内容过长已截断，完整信息请查看 GitHub）"
    if required_keywords:
        suffix = f"{suffix} [{required_keywords[0]}]"

    if payload.get("msg_type") == "text":
        current_len = len(str((payload.get("content") or {}).get("text") or ""))
    else:
        current_len = 0
        for el in payload.get("card", {}).get("elements") or []:
            if isinstance(el, dict) and el.get("tag") == "div" and isinstance(el.get("text"), dict):
                current_len = len(str(el["text"].get("content") or ""))
                break

    lo, hi = 0, current_len
    best = _truncate_main_body(payload, 0, suffix)
    while lo <= hi:
        mid = (lo + hi) // 2
        candidate = _truncate_main_body(payload, mid, suffix)
        size = len(json.dumps(candidate, ensure_ascii=False).encode("utf-8"))
        if size <= max_bytes:
            best = candidate
            lo = mid + 1
        else:
            hi = mid - 1

    ensured, _ = ensure_keywords_in_payload(best, required_keywords)
    return ensured


def convert_card_to_text_payload(
    card_payload: dict[str, Any],
    required_keywords: list[str],
) -> dict[str, Any]:
    """将 interactive 卡片转换为纯文本消息结构，用于极简模式或格式异常降级。"""
    card = card_payload.get("card") or {}
    title = str(((card.get("header") or {}).get("title") or {}).get("content") or "").strip()
    chunks: list[str] = []
    if title:
        chunks.append(title)

    for el in card.get("elements") or []:
        if not isinstance(el, dict):
            continue
        if isinstance(el.get("text"), dict) and el["text"].get("content"):
            clean = FONT_TAG_RE.sub("", str(el["text"]["content"]))
            chunks.append(clean)
        for sub in el.get("elements") or []:
            if isinstance(sub, dict) and sub.get("content"):
                chunks.append(str(sub["content"]))

    text_payload: dict[str, Any] = {
        "msg_type": "text",
        "content": {"text": "\n\n".join(c for c in chunks if c)},
    }
    ensured, _ = ensure_keywords_in_payload(text_payload, required_keywords)
    return enforce_payload_size_limit(ensured, required_keywords)


def build_payload(
    tpl: dict[str, Any],
    raw_data: dict[str, Any],
    *,
    msg_type: str = "interactive",
    status_override: str | None = None,
    title_override: str | None = None,
    summary_override: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """根据模板与业务数据渲染最终飞书消息载荷及校验元信息。"""
    skill = tpl["skill"]
    data = dict(raw_data)
    if status_override:
        data["status"] = status_override
    if summary_override:
        data["summary"] = summary_override
    if not data.get("timestamp"):
        data["timestamp"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    normalizer = SKILL_NORMALIZERS.get(skill)
    ctx = normalizer(data) if normalizer else data

    statuses: dict[str, Any] = tpl["statuses"]
    status_key = str(ctx.get("status") or tpl.get("default_status") or next(iter(statuses)))
    if status_key not in statuses:
        raise ValueError(f"skill '{skill}' 不支持状态 '{status_key}'，可选值: {', '.join(statuses.keys())}")

    status_cfg = statuses[status_key]
    ctx["status"] = status_key
    ctx["header_template"] = status_cfg.get("header_template", "blue")
    ctx["badge"] = render_template_string(str(status_cfg.get("badge") or status_key), ctx, strip_result=True)
    ctx["card_title"] = (
        title_override.strip()
        if title_override
        else render_template_string(str(status_cfg.get("title") or skill), ctx, strip_result=True)
    )

    rendered_sections = [
        render_template_string(sec, ctx, strip_result=True)
        for sec in tpl["body_sections"]
    ]
    body_markdown = "\n".join(sec for sec in rendered_sections if sec)
    if not body_markdown:
        body_markdown = f"**任务状态**：{ctx['badge']}"
    ctx["body_markdown"] = body_markdown
    default_note_tpl = f"skill: {skill} · {{{{timestamp}}}}"
    ctx["note_text"] = render_template_string(
        str(tpl.get("note_template") or default_note_tpl), ctx, strip_result=True
    )

    card_payload = apply_context_to_structure(tpl["card_template"], ctx)
    required_keywords = list(tpl.get("required_keywords") or [])

    if msg_type == "text":
        final_payload = convert_card_to_text_payload(card_payload, required_keywords)
    else:
        ensured, _ = ensure_keywords_in_payload(card_payload, required_keywords)
        final_payload = enforce_payload_size_limit(ensured, required_keywords)

    hit_keywords = find_matched_keywords(extract_visible_text(final_payload), required_keywords)
    meta = {
        "skill": skill,
        "status": status_key,
        "msg_type": final_payload.get("msg_type", msg_type),
        "hit_keywords": hit_keywords,
        "payload_bytes": len(json.dumps(final_payload, ensure_ascii=False).encode("utf-8")),
    }
    return final_payload, meta


def is_feishu_response_ok(resp: dict[str, Any]) -> bool:
    """判定飞书 Webhook 返回 JSON 是否真正成功。"""
    if "code" in resp:
        return resp.get("code") == 0
    if "StatusCode" in resp:
        return resp.get("StatusCode") == 0
    return False


def resolve_webhook_url(tpl: dict[str, Any], cli_override: str | None, *, require_non_empty: bool = False) -> str:
    if cli_override and cli_override.strip():
        return cli_override.strip()
    env_var = str(tpl.get("env_webhook_var") or "").strip()
    if env_var and os.environ.get(env_var, "").strip():
        return os.environ[env_var].strip()
    fallback = str(tpl.get("webhook_url") or "").strip()
    if require_non_empty and not fallback:
        hint = f"环境变量 {env_var} " if env_var else ""
        raise ValueError(f"未配置飞书 Webhook 地址，请设置{hint}或传入 --webhook-url")
    return fallback


def post_feishu_webhook(
    url: str,
    payload: dict[str, Any],
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    retries: int = DEFAULT_RETRIES,
) -> dict[str, Any]:
    """向飞书自定义机器人 Webhook 发送 POST 请求，带瞬时网络/5xx 重试。"""
    body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    last_err: Exception | None = None

    for attempt in range(1, max(1, retries) + 1):
        req = urllib.request.Request(
            url,
            data=body_bytes,
            method="POST",
            headers={
                "Content-Type": "application/json; charset=utf-8",
                "User-Agent": "tracking-harness-autopilot/1.0",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw_text = resp.read().decode("utf-8", errors="replace")
                parsed = json.loads(raw_text) if raw_text.strip() else {}
                if is_feishu_response_ok(parsed):
                    return parsed
                code = parsed.get("code", parsed.get("StatusCode"))
                msg = parsed.get("msg", parsed.get("StatusMessage", raw_text))
                raise FeishuApiError(code=code, message=str(msg), response=parsed)
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            try:
                parsed_err = json.loads(err_body)
            except json.JSONDecodeError:
                parsed_err = {"raw": err_body}
            if exc.code in (429, 500, 502, 503, 504) and attempt < retries:
                last_err = FeishuApiError(code=exc.code, message=f"HTTP {exc.code}: {err_body}", response=parsed_err)
                time.sleep(0.5 * (2 ** (attempt - 1)))
                continue
            code = parsed_err.get("code", parsed_err.get("StatusCode", exc.code))
            msg = parsed_err.get("msg", parsed_err.get("StatusMessage", err_body or str(exc)))
            raise FeishuApiError(code=code, message=f"HTTP {exc.code}: {msg}", response=parsed_err) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(0.5 * (2 ** (attempt - 1)))
                continue
            raise RuntimeError(f"请求飞书 Webhook 网络失败: {exc}") from exc

    raise RuntimeError(f"请求飞书 Webhook 失败: {last_err}")


class FeishuApiError(RuntimeError):
    """封装飞书 Webhook 返回的非 0 业务错误码。"""

    def __init__(self, code: Any, message: str, response: dict[str, Any] | None = None) -> None:
        super().__init__(f"飞书接口返回错误 (code={code}): {message}")
        self.code = code
        self.message = message
        self.response = response or {}


def send_with_fallback(
    tpl: dict[str, Any],
    webhook_url: str,
    payload: dict[str, Any],
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    retries: int = DEFAULT_RETRIES,
    allow_fallback: bool = True,
) -> tuple[dict[str, Any], dict[str, Any], bool]:
    """发送消息；若 interactive 卡片因格式问题触发 9499，自动降级为纯文本重发。"""
    try:
        resp = post_feishu_webhook(webhook_url, payload, timeout=timeout, retries=retries)
        return resp, payload, False
    except FeishuApiError as exc:
        is_card_format_err = (
            allow_fallback
            and payload.get("msg_type") == "interactive"
            and exc.code in (9499, 400)
        )
        if not is_card_format_err:
            raise
        required_keywords = list(tpl.get("required_keywords") or [])
        fallback_payload = convert_card_to_text_payload(payload, required_keywords)
        resp = post_feishu_webhook(webhook_url, fallback_payload, timeout=timeout, retries=retries)
        return resp, fallback_payload, True


def load_input_data(args: argparse.Namespace, tpl: dict[str, Any]) -> dict[str, Any]:
    """按优先级解析用户输入 JSON 数据：--use-example < --data-file < --data-json < --stdin。"""
    data: dict[str, Any] = {}
    if getattr(args, "use_example", False):
        data = dict(tpl.get("example_data") or {})

    if getattr(args, "data_file", ""):
        file_path = Path(args.data_file)
        if not file_path.is_file():
            raise FileNotFoundError(f"未找到数据文件: {file_path}")
        loaded = json.loads(file_path.read_text(encoding="utf-8-sig"))
        if not isinstance(loaded, dict):
            raise ValueError("--data-file 内容必须是 JSON 对象")
        data.update(loaded)

    if getattr(args, "data_json", ""):
        loaded = json.loads(args.data_json)
        if not isinstance(loaded, dict):
            raise ValueError("--data-json 内容必须是 JSON 对象")
        data.update(loaded)

    if getattr(args, "use_stdin", False):
        raw_stdin = sys.stdin.read().strip()
        if raw_stdin:
            loaded = json.loads(raw_stdin)
            if not isinstance(loaded, dict):
                raise ValueError("标准输入内容必须是 JSON 对象")
            data.update(loaded)

    verify_report_arg = getattr(args, "verify_report", "") or str(data.get("verify_report_path") or "")
    if verify_report_arg:
        report_path = Path(verify_report_arg)
        if getattr(args, "verify_report", "") or report_path.is_file():
            data = merge_verify_report(data, report_path)

    return data


def _add_render_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--skill", required=True, choices=SUPPORTED_SKILLS, help="目标 Skill 名称")
    parser.add_argument("--data-file", default="", help="输入摘要数据的 JSON 文件路径")
    parser.add_argument("--data-json", default="", help="内联输入摘要 JSON 字符串")
    parser.add_argument("--stdin", dest="use_stdin", action="store_true", help="从标准输入读取 JSON 数据")
    parser.add_argument("--use-example", action="store_true", help="使用模板内置 example_data 渲染")
    parser.add_argument("--verify-report", default="", help="可选：verify-report.json 路径，自动补齐门禁与 E2E 字段")
    parser.add_argument("--status", default="", help="显式覆盖任务状态")
    parser.add_argument("--title", default="", help="显式覆盖消息卡片标题")
    parser.add_argument("--summary", default="", help="显式覆盖本次摘要文本")
    parser.add_argument("--msg-type", default="interactive", choices=["interactive", "text"], help="消息类型")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Tracking Harness Autopilot 飞书群机器人通知工具")
    sub = parser.add_subparsers(dest="command", required=True)

    p_send = sub.add_parser("send", help="渲染模板并推送消息到对应飞书群机器人")
    _add_render_options(p_send)
    p_send.add_argument("--webhook-url", default="", help="覆盖模板默认飞书 Webhook 地址")
    p_send.add_argument("--dry-run", action="store_true", help="仅渲染与校验关键词，不发送真实网络请求")
    p_send.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_SECONDS, help="HTTP 超时秒数")
    p_send.add_argument("--retries", type=int, default=DEFAULT_RETRIES, help="失败最大重试次数")
    p_send.add_argument("--no-fallback", action="store_true", help="禁用卡片 9499 异常时自动降级纯文本")

    p_render = sub.add_parser("render", help="仅渲染并校验飞书消息体（等同预览模式）")
    _add_render_options(p_render)

    sub.add_parser("list-templates", help="列出所有已配置的飞书消息模板与关键词")
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    repo_root = find_repo_root()

    if args.command == "list-templates":
        items = []
        for skill in SUPPORTED_SKILLS:
            tpl_path = get_template_path(repo_root, skill)
            tpl = load_template(repo_root, skill)
            items.append({
                "skill": skill,
                "template_path": str(tpl_path),
                "webhook_masked": mask_webhook_url(tpl["webhook_url"]),
                "required_keywords": tpl["required_keywords"],
                "statuses": list(tpl["statuses"].keys()),
            })
        print(json.dumps({"ok": True, "templates": items}, ensure_ascii=False, indent=2))
        return 0

    tpl = load_template(repo_root, args.skill)
    raw_data = load_input_data(args, tpl)
    payload, meta = build_payload(
        tpl,
        raw_data,
        msg_type=args.msg_type,
        status_override=args.status or None,
        title_override=args.title or None,
        summary_override=args.summary or None,
    )

    if args.command == "render":
        print(
            json.dumps(
                {
                    "ok": True,
                    **meta,
                    "webhook_masked": mask_webhook_url(tpl["webhook_url"]),
                    "payload": payload,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if args.command == "send":
        webhook_url = resolve_webhook_url(tpl, args.webhook_url, require_non_empty=not args.dry_run)
        if args.dry_run:
            print(
                json.dumps(
                    {
                        "ok": True,
                        "dry_run": True,
                        **meta,
                        "webhook_masked": mask_webhook_url(webhook_url),
                        "payload": payload,
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
            return 0

        resp, sent_payload, fallback_used = send_with_fallback(
            tpl,
            webhook_url,
            payload,
            timeout=args.timeout,
            retries=args.retries,
            allow_fallback=not args.no_fallback,
        )
        final_keywords = find_matched_keywords(
            extract_visible_text(sent_payload),
            list(tpl.get("required_keywords") or []),
        )
        print(
            json.dumps(
                {
                    "ok": True,
                    "dry_run": False,
                    "skill": meta["skill"],
                    "status": meta["status"],
                    "msg_type": sent_payload.get("msg_type", meta["msg_type"]),
                    "fallback_used": fallback_used,
                    "hit_keywords": final_keywords,
                    "payload_bytes": len(json.dumps(sent_payload, ensure_ascii=False).encode("utf-8")),
                    "webhook_masked": mask_webhook_url(webhook_url),
                    "response": resp,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    return 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise SystemExit(1)
