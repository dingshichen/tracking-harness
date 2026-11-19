#!/usr/bin/env python3
"""
GitLab REST API v4 CLI for Tracking Harness Autopilot.
零第三方依赖（仅用 Python 3.13 标准库），支持：
- 静默读取纯文本单行或 KEY=VALUE 格式的 .env.autopilot.local Token
- 标准标签体系初始化（auth-check --ensure-labels）
- 基于隐藏指纹的 Issue 幂等创建与去重追加
- 原子状态流转（ready -> in-progress -> in-review / blocked）
- 截图/附件上传（POST /projects/:id/uploads）
- MR 幂等创建、状态同步与人工 Review 讨论线程拉取/回复

@author ding.shichen
"""

from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

# 确保 Windows 下 stdout/stderr 始终使用 UTF-8
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

DEFAULT_BASE_URL = "http://10.20.30.111"
DEFAULT_PROJECT_PATH = "tracking-harness/tracking-harness"

STATE_LABELS = (
    "autopilot::ready",
    "autopilot::in-progress",
    "autopilot::in-review",
    "autopilot::blocked",
)

STANDARD_LABELS: list[dict[str, str]] = [
    {"name": "autopilot::ready", "color": "#0052CC", "description": "待无人值守代理领取开发的 Issue"},
    {"name": "autopilot::in-progress", "color": "#D97706", "description": "无人值守代理正在隔离分支开发中"},
    {"name": "autopilot::in-review", "color": "#7C3AED", "description": "已提交 MR 与全栈验证证据，等待人工审批"},
    {"name": "autopilot::blocked", "color": "#DC2626", "description": "触发熔断或需要人工决策，暂停自动重试"},
    {"name": "priority::P0", "color": "#B91C1C", "description": "阻断/崩溃/核心流程不可用"},
    {"name": "priority::P1", "color": "#EA580C", "description": "明显功能缺口或严重交互体验缺陷"},
    {"name": "priority::P2", "color": "#2563EB", "description": "对标 Claude/Codex 的精细 UX 质感打磨"},
    {"name": "area::web", "color": "#0891B2", "description": "Web 工作台 (apps/web)"},
    {"name": "area::ui-ux", "color": "#DB2777", "description": "共享工作台视觉与交互体验 (packages/ui)"},
    {"name": "area::desktop", "color": "#4F46E5", "description": "桌面壳应用 (apps/desktop Tauri/Electron)"},
    {"name": "area::control-plane", "color": "#0D9488", "description": "云端网关与 Routines (apps/control-plane)"},
    {"name": "area::server-core", "color": "#65A30D", "description": "核心引擎、协议与驱动 (packages/harness-*)"},
    {"name": "type::bug", "color": "#E11D48", "description": "功能或运行时缺陷"},
    {"name": "type::ux", "color": "#C96442", "description": "用户体验与视觉交互优化"},
    {"name": "type::e2e", "color": "#0284C7", "description": "端到端测试与回归门禁问题"},
]

PRIORITY_RANK = {
    "priority::P0": 0,
    "priority::P1": 1,
    "priority::P2": 2,
}


def find_repo_root() -> Path:
    """向上查找仓库根目录（兼容在 git worktree 内执行）。"""
    env_root = os.environ.get("AUTOPILOT_REPO_ROOT")
    if env_root:
        return Path(env_root).resolve()

    cur = Path.cwd().resolve()
    for candidate in (cur, *cur.parents):
        if (candidate / ".env.autopilot.local").exists():
            return candidate
    # 若在 worktree 内未放 .env.autopilot.local，尝试回到主仓库目录
    for candidate in (cur, *cur.parents):
        git_marker = candidate / ".git"
        if git_marker.is_file():
            try:
                raw = git_marker.read_text(encoding="utf-8").strip()
                if raw.startswith("gitdir:"):
                    gitdir = Path(raw.split(":", 1)[1].strip())
                    if not gitdir.is_absolute():
                        gitdir = (candidate / gitdir).resolve()
                    # .git/worktrees/<name> -> 上两级即主仓库 .git
                    main_repo = gitdir.parent.parent.parent
                    if (main_repo / ".env.autopilot.local").exists():
                        return main_repo
            except OSError:
                pass
        if git_marker.exists():
            return candidate
    return Path(__file__).resolve().parents[2]


def load_config(repo_root: Path) -> dict[str, str]:
    """
    静默读取 GitLab 配置与 Token。
    支持：
    1. .env.autopilot.local 内容为纯文本完整 Token（单行）
    2. .env.autopilot.local 内容为 KEY=VALUE 配置项
    3. 环境变量覆盖（TRACKING_HARNESS_GITLAB_TOKEN / GITLAB_TOKEN / GITLAB_BASE_URL / GITLAB_PROJECT_PATH）
    """
    cfg = {
        "base_url": DEFAULT_BASE_URL,
        "project_path": DEFAULT_PROJECT_PATH,
        "token": "",
    }

    local_file = repo_root / ".env.autopilot.local"
    if local_file.is_file():
        lines = [
            line.strip()
            for line in local_file.read_text(encoding="utf-8-sig").splitlines()
            if line.strip() and not line.strip().startswith("#")
        ]
        if len(lines) == 1 and "=" not in lines[0]:
            cfg["token"] = lines[0].strip().strip('"').strip("'")
        else:
            for line in lines:
                if "=" not in line:
                    if not cfg["token"]:
                        cfg["token"] = line.strip().strip('"').strip("'")
                    continue
                k, v = line.split("=", 1)
                key = k.strip()
                val = v.strip().strip('"').strip("'")
                if key in ("TRACKING_HARNESS_GITLAB_TOKEN", "GITLAB_TOKEN", "GITLAB_PRIVATE_TOKEN") and val:
                    cfg["token"] = val
                elif key == "GITLAB_BASE_URL" and val:
                    cfg["base_url"] = val.rstrip("/")
                elif key == "GITLAB_PROJECT_PATH" and val:
                    cfg["project_path"] = val.strip("/")

    if os.environ.get("GITLAB_BASE_URL"):
        cfg["base_url"] = os.environ["GITLAB_BASE_URL"].rstrip("/")
    if os.environ.get("GITLAB_PROJECT_PATH"):
        cfg["project_path"] = os.environ["GITLAB_PROJECT_PATH"].strip("/")
    env_token = (
        os.environ.get("TRACKING_HARNESS_GITLAB_TOKEN")
        or os.environ.get("GITLAB_TOKEN")
        or os.environ.get("GITLAB_PRIVATE_TOKEN")
    )
    if env_token:
        cfg["token"] = env_token.strip()

    return cfg


def redact(text: str, token: str) -> str:
    if not token:
        return text
    return text.replace(token, "***REDACTED***")


class GitLabClient:
    def __init__(self, base_url: str, project_path: str, token: str, timeout: int = 30):
        if not token:
            raise RuntimeError(
                "未找到 GitLab Token：请将 Token 写入仓库根目录 .env.autopilot.local 或设置 TRACKING_HARNESS_GITLAB_TOKEN。"
            )
        self.base_url = base_url.rstrip("/")
        self.project_path = project_path.strip("/")
        self.project_encoded = urllib.parse.quote(self.project_path, safe="")
        self._token = token
        self.timeout = timeout

    def _request(
        self,
        method: str,
        api_path: str,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        raw_body: bytes | None = None,
        content_type: str | None = None,
    ) -> Any:
        url = f"{self.base_url}/api/v4{api_path}"
        if params:
            clean = {k: v for k, v in params.items() if v is not None and v != ""}
            if clean:
                url = f"{url}?{urllib.parse.urlencode(clean, doseq=True)}"

        headers = {
            "PRIVATE-TOKEN": self._token,
            "Accept": "application/json",
            "User-Agent": "tracking-harness-autopilot/1.0",
        }
        data: bytes | None = raw_body
        if json_body is not None:
            data = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        elif content_type:
            headers["Content-Type"] = content_type

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as exc:
            err_body = ""
            try:
                err_body = exc.read().decode("utf-8", errors="replace")[:500]
            except Exception:
                pass
            raise RuntimeError(
                redact(f"GitLab API HTTP {exc.code} {method} {api_path}: {err_body}", self._token)
            ) from None
        except urllib.error.URLError as exc:
            raise RuntimeError(
                redact(f"GitLab API 网络错误 {method} {api_path}: {exc.reason}", self._token)
            ) from None

    def get_project(self) -> dict[str, Any]:
        return self._request("GET", f"/projects/{self.project_encoded}")

    def get_user(self) -> dict[str, Any]:
        return self._request("GET", "/user")

    def list_labels(self) -> list[dict[str, Any]]:
        return self._request("GET", f"/projects/{self.project_encoded}/labels", {"per_page": 100})

    def ensure_labels(self) -> dict[str, Any]:
        existing = {lbl["name"] for lbl in self.list_labels()}
        created: list[str] = []
        skipped: list[str] = []
        for spec in STANDARD_LABELS:
            if spec["name"] in existing:
                skipped.append(spec["name"])
                continue
            self._request("POST", f"/projects/{self.project_encoded}/labels", json_body=spec)
            created.append(spec["name"])
        return {"created": created, "existing": skipped}

    def list_issues(
        self,
        state: str = "opened",
        labels: str | None = None,
        per_page: int = 100,
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {
            "state": state,
            "per_page": per_page,
            "order_by": "created_at",
            "sort": "asc",
        }
        if labels:
            params["labels"] = labels
        return self._request("GET", f"/projects/{self.project_encoded}/issues", params)

    def get_issue(self, iid: int) -> dict[str, Any]:
        issue = self._request("GET", f"/projects/{self.project_encoded}/issues/{iid}")
        notes = self._request(
            "GET",
            f"/projects/{self.project_encoded}/issues/{iid}/notes",
            {"per_page": 50, "sort": "asc"},
        )
        return {
            "iid": issue["iid"],
            "title": issue["title"],
            "state": issue["state"],
            "labels": issue.get("labels", []),
            "description": issue.get("description", ""),
            "web_url": issue.get("web_url", ""),
            "created_at": issue.get("created_at", ""),
            "updated_at": issue.get("updated_at", ""),
            "notes": [
                {
                    "id": n["id"],
                    "author": (n.get("author") or {}).get("username", ""),
                    "body": n.get("body", ""),
                    "system": bool(n.get("system", False)),
                    "created_at": n.get("created_at", ""),
                }
                for n in notes
                if not n.get("system")
            ],
        }

    def add_issue_note(self, iid: int, body: str) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/projects/{self.project_encoded}/issues/{iid}/notes",
            json_body={"body": body},
        )

    def update_issue(self, iid: int, **fields: Any) -> dict[str, Any]:
        return self._request(
            "PUT",
            f"/projects/{self.project_encoded}/issues/{iid}",
            json_body=fields,
        )

    def create_issue_idempotent(
        self,
        title: str,
        description: str,
        labels: list[str],
        fingerprint: str | None = None,
        allow_duplicate: bool = False,
    ) -> dict[str, Any]:
        fp_hash = ""
        fp_marker = ""
        if fingerprint:
            fp_hash = hashlib.sha1(fingerprint.strip().encode("utf-8")).hexdigest()[:16]
            fp_marker = f"<!-- autopilot-fingerprint: {fp_hash} ({fingerprint.strip()}) -->"

        if fp_hash and not allow_duplicate:
            open_issues = self.list_issues(state="opened", per_page=100)
            for item in open_issues:
                desc = item.get("description") or ""
                if f"autopilot-fingerprint: {fp_hash}" in desc:
                    note_body = (
                        f"🔁 **Autopilot 巡检再次复现此问题**（指纹 `{fp_hash}`）\n\n"
                        f"未重复新建 Issue，补充本次发现摘要：\n\n{description[:1800]}"
                    )
                    self.add_issue_note(item["iid"], note_body)
                    return {
                        "action": "deduplicated",
                        "iid": item["iid"],
                        "web_url": item.get("web_url", ""),
                        "fingerprint": fp_hash,
                    }

        full_desc = f"{description.rstrip()}\n\n{fp_marker}\n" if fp_marker else description
        created = self._request(
            "POST",
            f"/projects/{self.project_encoded}/issues",
            json_body={
                "title": title,
                "description": full_desc,
                "labels": ",".join(dict.fromkeys(labels)),
            },
        )
        return {
            "action": "created",
            "iid": created["iid"],
            "web_url": created.get("web_url", ""),
            "labels": created.get("labels", []),
            "fingerprint": fp_hash,
        }

    def transition_issue(self, iid: int, target_state: str, comment: str | None = None) -> dict[str, Any]:
        target_label = f"autopilot::{target_state}"
        if target_label not in STATE_LABELS:
            raise ValueError(f"非法状态: {target_state}，可选: ready / in-progress / in-review / blocked")

        issue = self._request("GET", f"/projects/{self.project_encoded}/issues/{iid}")
        current_labels = list(issue.get("labels", []))
        next_labels = [lbl for lbl in current_labels if lbl not in STATE_LABELS]
        next_labels.append(target_label)
        updated = self.update_issue(iid, labels=",".join(dict.fromkeys(next_labels)))
        if comment:
            self.add_issue_note(iid, comment)
        return {
            "iid": updated["iid"],
            "state_label": target_label,
            "labels": updated.get("labels", []),
            "web_url": updated.get("web_url", ""),
        }

    def claim_issue(self, iid: int, worker: str) -> dict[str, Any]:
        issue = self._request("GET", f"/projects/{self.project_encoded}/issues/{iid}")
        if issue.get("state") != "opened":
            return {"claimed": False, "reason": f"Issue #{iid} 当前状态为 {issue.get('state')}"}
        labels = set(issue.get("labels", []))
        if "autopilot::in-progress" in labels:
            return {"claimed": False, "reason": f"Issue #{iid} 已被其他任务认领 (autopilot::in-progress)"}
        if "autopilot::in-review" in labels:
            return {"claimed": False, "reason": f"Issue #{iid} 正在等待 MR 审批 (autopilot::in-review)"}
        res = self.transition_issue(
            iid,
            "in-progress",
            comment=f"🤖 **Autopilot Worker `{worker}` 已认领此 Issue**，准备在隔离 worktree 中开发与全栈验证。",
        )
        return {"claimed": True, **res}

    def upload_asset(self, file_path: Path) -> dict[str, Any]:
        if not file_path.is_file():
            raise FileNotFoundError(f"上传文件不存在: {file_path}")
        boundary = f"----AutopilotBoundary{uuid.uuid4().hex}"
        mime = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
        file_bytes = file_path.read_bytes()
        head = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{file_path.name}"\r\n'
            f"Content-Type: {mime}\r\n\r\n"
        ).encode("utf-8")
        tail = f"\r\n--{boundary}--\r\n".encode("utf-8")
        payload = head + file_bytes + tail
        res = self._request(
            "POST",
            f"/projects/{self.project_encoded}/uploads",
            raw_body=payload,
            content_type=f"multipart/form-data; boundary={boundary}",
        )
        return {
            "alt": res.get("alt", file_path.name),
            "url": res.get("url", ""),
            "full_path": res.get("full_path", ""),
            "markdown": res.get("markdown", ""),
        }

    def create_or_update_mr(
        self,
        source_branch: str,
        target_branch: str,
        title: str,
        description: str,
        labels: list[str],
        remove_source_branch: bool = True,
    ) -> dict[str, Any]:
        existing = self._request(
            "GET",
            f"/projects/{self.project_encoded}/merge_requests",
            {"state": "opened", "source_branch": source_branch},
        )
        if existing:
            mr = existing[0]
            updated = self._request(
                "PUT",
                f"/projects/{self.project_encoded}/merge_requests/{mr['iid']}",
                json_body={
                    "title": title,
                    "description": description,
                    "labels": ",".join(dict.fromkeys(labels)),
                    "remove_source_branch": remove_source_branch,
                },
            )
            return {
                "action": "updated",
                "iid": updated["iid"],
                "web_url": updated.get("web_url", ""),
                "source_branch": updated.get("source_branch", ""),
                "state": updated.get("state", ""),
            }

        created = self._request(
            "POST",
            f"/projects/{self.project_encoded}/merge_requests",
            json_body={
                "source_branch": source_branch,
                "target_branch": target_branch,
                "title": title,
                "description": description,
                "labels": ",".join(dict.fromkeys(labels)),
                "remove_source_branch": remove_source_branch,
            },
        )
        return {
            "action": "created",
            "iid": created["iid"],
            "web_url": created.get("web_url", ""),
            "source_branch": created.get("source_branch", ""),
            "state": created.get("state", ""),
        }

    def list_mrs(self, state: str = "opened", labels: str | None = None, per_page: int = 50) -> list[dict[str, Any]]:
        params: dict[str, Any] = {"state": state, "per_page": per_page, "order_by": "updated_at", "sort": "desc"}
        if labels:
            params["labels"] = labels
        items = self._request("GET", f"/projects/{self.project_encoded}/merge_requests", params)
        return [
            {
                "iid": m["iid"],
                "title": m["title"],
                "state": m["state"],
                "source_branch": m.get("source_branch", ""),
                "target_branch": m.get("target_branch", ""),
                "labels": m.get("labels", []),
                "web_url": m.get("web_url", ""),
                "has_conflicts": bool(m.get("has_conflicts", False)),
                "updated_at": m.get("updated_at", ""),
            }
            for m in items
        ]

    def get_mr_discussions(self, iid: int) -> list[dict[str, Any]]:
        raw = self._request(
            "GET",
            f"/projects/{self.project_encoded}/merge_requests/{iid}/discussions",
            {"per_page": 100},
        )
        out: list[dict[str, Any]] = []
        for disc in raw:
            notes = [n for n in disc.get("notes", []) if not n.get("system")]
            if not notes:
                continue
            resolvable = any(n.get("resolvable") for n in notes)
            resolved = all(n.get("resolved", False) for n in notes if n.get("resolvable")) if resolvable else False
            out.append(
                {
                    "id": disc["id"],
                    "resolvable": resolvable,
                    "resolved": resolved,
                    "notes": [
                        {
                            "id": n["id"],
                            "author": (n.get("author") or {}).get("username", ""),
                            "body": n.get("body", ""),
                            "position": n.get("position"),
                            "created_at": n.get("created_at", ""),
                        }
                        for n in notes
                    ],
                }
            )
        return out

    def reply_mr_discussion(self, iid: int, discussion_id: str, body: str) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/projects/{self.project_encoded}/merge_requests/{iid}/discussions/{discussion_id}/notes",
            json_body={"body": body},
        )

    def add_mr_note(self, iid: int, body: str) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/projects/{self.project_encoded}/merge_requests/{iid}/notes",
            json_body={"body": body},
        )


def read_text_arg(inline: str | None, file_path: str | None) -> str:
    if file_path:
        return Path(file_path).read_text(encoding="utf-8")
    return inline or ""


def sort_issues_by_priority(issues: list[dict[str, Any]]) -> list[dict[str, Any]]:
    def key_fn(item: dict[str, Any]) -> tuple[int, str]:
        labels = item.get("labels", [])
        rank = 99
        for lbl in labels:
            if lbl in PRIORITY_RANK:
                rank = min(rank, PRIORITY_RANK[lbl])
        return (rank, item.get("created_at", ""))

    return sorted(issues, key=key_fn)


def extract_fingerprint(description: str) -> str:
    match = re.search(r"autopilot-fingerprint:\s*([0-9a-f]{8,40})", description or "")
    return match.group(1) if match else ""


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Tracking Harness GitLab Autopilot CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_auth = sub.add_parser("auth-check", help="校验 GitLab 连通性与权限，可选初始化标准标签")
    p_auth.add_argument("--ensure-labels", action="store_true")

    p_list = sub.add_parser("issue-list", help="拉取 Issue 队列与存量统计")
    p_list.add_argument("--state", default="opened", choices=["opened", "closed", "all"])
    p_list.add_argument("--label", default="")
    p_list.add_argument("--limit", type=int, default=50)

    p_get = sub.add_parser("issue-get", help="查看单个 Issue 详情及评论")
    p_get.add_argument("--iid", type=int, required=True)

    p_create = sub.add_parser("issue-create", help="带指纹去重创建 Issue")
    p_create.add_argument("--title", required=True)
    p_create.add_argument("--body", default="")
    p_create.add_argument("--body-file", default="")
    p_create.add_argument("--labels", default="autopilot::ready")
    p_create.add_argument("--fingerprint", default="")
    p_create.add_argument("--allow-duplicate", action="store_true")

    p_claim = sub.add_parser("issue-claim", help="原子认领 Issue")
    p_claim.add_argument("--iid", type=int, required=True)
    p_claim.add_argument("--worker", default="antigravity-solver")

    p_trans = sub.add_parser("issue-transition", help="切换 Issue 状态标签")
    p_trans.add_argument("--iid", type=int, required=True)
    p_trans.add_argument("--to", required=True, choices=["ready", "in-progress", "in-review", "blocked"])
    p_trans.add_argument("--comment", default="")
    p_trans.add_argument("--comment-file", default="")

    p_comment = sub.add_parser("issue-comment", help="在 Issue 下追加评论")
    p_comment.add_argument("--iid", type=int, required=True)
    p_comment.add_argument("--body", default="")
    p_comment.add_argument("--body-file", default="")

    p_upload = sub.add_parser("upload-asset", help="上传截图/附件并返回 Markdown 链接")
    p_upload.add_argument("--file", required=True)

    p_mr = sub.add_parser("mr-create", help="幂等创建或更新 Merge Request")
    p_mr.add_argument("--source-branch", required=True)
    p_mr.add_argument("--target-branch", default="main")
    p_mr.add_argument("--title", required=True)
    p_mr.add_argument("--body", default="")
    p_mr.add_argument("--body-file", default="")
    p_mr.add_argument("--labels", default="autopilot::in-review")
    p_mr.add_argument("--issue-iid", type=int, default=0)

    p_mr_list = sub.add_parser("mr-list-active", help="拉取 Autopilot 相关 MR")
    p_mr_list.add_argument("--state", default="opened", choices=["opened", "merged", "closed", "all"])
    p_mr_list.add_argument("--label", default="")

    p_mr_disc = sub.add_parser("mr-discussions", help="拉取 MR 讨论线程（用于响应人工 Review）")
    p_mr_disc.add_argument("--iid", type=int, required=True)

    p_mr_reply = sub.add_parser("mr-reply", help="回复 MR 讨论或发表 MR 评论")
    p_mr_reply.add_argument("--iid", type=int, required=True)
    p_mr_reply.add_argument("--discussion-id", default="")
    p_mr_reply.add_argument("--body", default="")
    p_mr_reply.add_argument("--body-file", default="")

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    repo_root = find_repo_root()
    cfg = load_config(repo_root)
    client = GitLabClient(cfg["base_url"], cfg["project_path"], cfg["token"])

    if args.command == "auth-check":
        project = client.get_project()
        user_info: dict[str, Any] = {}
        try:
            u = client.get_user()
            user_info = {"username": u.get("username"), "name": u.get("name"), "id": u.get("id")}
        except RuntimeError:
            user_info = {"note": "Project/Group Access Token（无 /user 接口权限，项目接口可用）"}
        result: dict[str, Any] = {
            "ok": True,
            "base_url": cfg["base_url"],
            "project": {
                "id": project.get("id"),
                "path_with_namespace": project.get("path_with_namespace"),
                "default_branch": project.get("default_branch"),
                "issues_enabled": project.get("issues_enabled"),
                "merge_requests_enabled": project.get("merge_requests_enabled"),
                "web_url": project.get("web_url"),
            },
            "identity": user_info,
        }
        if args.ensure_labels:
            result["labels"] = client.ensure_labels()
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-list":
        all_open = client.list_issues(state="opened", per_page=100)
        counts = {
            "ready": sum(1 for i in all_open if "autopilot::ready" in i.get("labels", [])),
            "in_progress": sum(1 for i in all_open if "autopilot::in-progress" in i.get("labels", [])),
            "in_review": sum(1 for i in all_open if "autopilot::in-review" in i.get("labels", [])),
            "blocked": sum(1 for i in all_open if "autopilot::blocked" in i.get("labels", [])),
            "total_opened": len(all_open),
        }
        counts["active_backlog"] = counts["ready"] + counts["in_progress"]
        raw = client.list_issues(state=args.state, labels=args.label or None, per_page=min(args.limit, 100))
        ordered = sort_issues_by_priority(raw)[: args.limit]
        print(
            json.dumps(
                {
                    "counts": counts,
                    "issues": [
                        {
                            "iid": i["iid"],
                            "title": i["title"],
                            "state": i["state"],
                            "labels": i.get("labels", []),
                            "fingerprint": extract_fingerprint(i.get("description") or ""),
                            "web_url": i.get("web_url", ""),
                            "created_at": i.get("created_at", ""),
                        }
                        for i in ordered
                    ],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if args.command == "issue-get":
        print(json.dumps(client.get_issue(args.iid), ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-create":
        body = read_text_arg(args.body, args.body_file)
        labels = [x.strip() for x in args.labels.split(",") if x.strip()]
        if not any(lbl in STATE_LABELS for lbl in labels):
            labels.insert(0, "autopilot::ready")
        res = client.create_issue_idempotent(
            title=args.title,
            description=body,
            labels=labels,
            fingerprint=args.fingerprint or None,
            allow_duplicate=args.allow_duplicate,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-claim":
        print(json.dumps(client.claim_issue(args.iid, args.worker), ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-transition":
        comment = read_text_arg(args.comment, args.comment_file) or None
        print(json.dumps(client.transition_issue(args.iid, args.to, comment), ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-comment":
        body = read_text_arg(args.body, args.body_file)
        res = client.add_issue_note(args.iid, body)
        print(json.dumps({"ok": True, "note_id": res.get("id")}, ensure_ascii=False, indent=2))
        return 0

    if args.command == "upload-asset":
        res = client.upload_asset(Path(args.file))
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "mr-create":
        body = read_text_arg(args.body, args.body_file)
        if args.issue_iid and f"#{args.issue_iid}" not in body:
            body = f"Closes #{args.issue_iid}\n\n{body}"
        labels = [x.strip() for x in args.labels.split(",") if x.strip()]
        res = client.create_or_update_mr(
            source_branch=args.source_branch,
            target_branch=args.target_branch,
            title=args.title,
            description=body,
            labels=labels,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "mr-list-active":
        print(
            json.dumps(
                client.list_mrs(state=args.state, labels=args.label or None),
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if args.command == "mr-discussions":
        print(json.dumps(client.get_mr_discussions(args.iid), ensure_ascii=False, indent=2))
        return 0

    if args.command == "mr-reply":
        body = read_text_arg(args.body, args.body_file)
        if args.discussion_id:
            res = client.reply_mr_discussion(args.iid, args.discussion_id, body)
        else:
            res = client.add_mr_note(args.iid, body)
        print(json.dumps({"ok": True, "note_id": res.get("id")}, ensure_ascii=False, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise SystemExit(1)
