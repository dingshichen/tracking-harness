#!/usr/bin/env python3
"""
GitHub REST API v3 & GraphQL CLI for Tracking Harness Autopilot.
零第三方依赖（仅用 Python 3.13 标准库），支持：
- 多源静默凭证解析（环境变量 -> .env.autopilot.local -> gh auth token）
- 标准标签体系初始化（auth-check --ensure-labels）
- 基于隐藏指纹的 Issue 幂等创建与去重追加（自动过滤 PR）
- 原子状态流转（ready -> in-progress -> in-review / blocked）
- 截图/附件上传至 GitHub Release（autopilot-assets）并返回 Markdown 链接
- PR 幂等创建、merged 状态精确同步与 GraphQL Review Thread 拉取/回复

@author ding.shichen
"""

from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any

# 确保 Windows 下 stdout/stderr 始终使用 UTF-8
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

DEFAULT_API_URL = "https://api.github.com"
DEFAULT_REPOSITORY = "dingshichen/tracking-harness"
DEFAULT_ASSETS_TAG = "autopilot-assets"

STATE_LABELS = (
    "autopilot::ready",
    "autopilot::in-progress",
    "autopilot::in-review",
    "autopilot::blocked",
)

# GitHub Label API 的 color 字段不带 '#' 前缀
STANDARD_LABELS: list[dict[str, str]] = [
    {"name": "autopilot::ready", "color": "0052CC", "description": "待无人值守代理领取开发的 Issue"},
    {"name": "autopilot::in-progress", "color": "D97706", "description": "无人值守代理正在隔离分支开发中"},
    {"name": "autopilot::in-review", "color": "7C3AED", "description": "已提交 PR 与全栈验证证据，等待人工审批"},
    {"name": "autopilot::blocked", "color": "DC2626", "description": "触发熔断或需要人工决策，暂停自动重试"},
    {"name": "priority::P0", "color": "B91C1C", "description": "阻断/崩溃/核心流程不可用"},
    {"name": "priority::P1", "color": "EA580C", "description": "明显功能缺口或严重交互体验缺陷"},
    {"name": "priority::P2", "color": "2563EB", "description": "对标 Claude/Codex 的精细 UX 质感打磨"},
    {"name": "area::web", "color": "0891B2", "description": "Web 工作台 (apps/web)"},
    {"name": "area::ui-ux", "color": "DB2777", "description": "共享工作台视觉与交互体验 (packages/ui)"},
    {"name": "area::desktop", "color": "4F46E5", "description": "桌面壳应用 (apps/desktop Tauri/Electron)"},
    {"name": "area::admin", "color": "7C3AED", "description": "中控管理控制台 (apps/admin)"},
    {"name": "area::control-plane", "color": "0D9488", "description": "统一中控后端、LLM 网关与沙箱编排 (apps/control-plane)"},
    {"name": "area::auth-security", "color": "BE123C", "description": "中控认证、RBAC 权限、密钥托管与安全策略"},
    {"name": "area::server-core", "color": "65A30D", "description": "核心引擎、协议与驱动 (packages/harness-*)"},
    {"name": "type::bug", "color": "E11D48", "description": "功能或运行时缺陷"},
    {"name": "type::ux", "color": "C96442", "description": "用户体验与视觉交互优化"},
    {"name": "type::e2e", "color": "0284C7", "description": "端到端测试与回归门禁问题"},
]

PRIORITY_RANK = {
    "priority::P0": 0,
    "priority::P1": 1,
    "priority::P2": 2,
}

GITHUB_REMOTE_RE = re.compile(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?/?$", re.IGNORECASE)


def find_repo_root() -> Path:
    """向上查找仓库根目录（兼容在 .worktrees / .claude/worktrees 内执行）。"""
    env_root = os.environ.get("AUTOPILOT_REPO_ROOT")
    if env_root:
        return Path(env_root).resolve()

    cur = Path.cwd().resolve()
    for candidate in (cur, *cur.parents):
        if (candidate / ".env.autopilot.local").exists():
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
                    for parent in (gitdir, *gitdir.parents):
                        if parent.name == ".git" and parent.parent.is_dir():
                            main_repo = parent.parent
                            if (main_repo / ".env.autopilot.local").exists() or (main_repo / ".agents" / "skills").is_dir():
                                return main_repo
            except OSError:
                pass
    for candidate in (cur, *cur.parents):
        if (candidate / ".agents" / "skills").is_dir() or (candidate / ".git").exists():
            return candidate
    return Path(__file__).resolve().parents[2]


def parse_github_repo_from_remote(repo_root: Path) -> str:
    """从 git origin remote URL 解析 owner/repo。"""
    try:
        res = subprocess.run(
            ["git", "remote", "get-url", "origin"],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=5,
        )
        if res.returncode == 0 and res.stdout:
            m = GITHUB_REMOTE_RE.search(res.stdout.strip())
            if m:
                return m.group(1)
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def _resolve_gh_binary() -> str | None:
    """定位本机 gh CLI 路径（兼容 Windows 默认安装目录）。"""
    found = shutil.which("gh")
    if found:
        return found
    home = Path.home()
    candidates = [
        Path(r"C:\Program Files\GitHub CLI\gh.exe"),
        Path(r"C:\Program Files (x86)\GitHub CLI\gh.exe"),
        home / "AppData" / "Local" / "Programs" / "GitHub CLI" / "gh.exe",
        home / "scoop" / "shims" / "gh.exe",
    ]
    for path in candidates:
        if path.is_file():
            return str(path)
    return None


def read_gh_cli_token() -> str:
    """尝试从本机已认证的 gh CLI keyring 中静默读取 Token。"""
    gh_bin = _resolve_gh_binary()
    if not gh_bin:
        return ""
    try:
        res = subprocess.run(
            [gh_bin, "auth", "token"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=8,
        )
        if res.returncode == 0 and res.stdout:
            return res.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def _looks_like_github_token(val: str) -> bool:
    """排除旧版 GitLab PAT (glpat-*)，避免迁移过渡期误识别。"""
    clean = val.strip()
    return bool(clean) and not clean.startswith("glpat-")


def load_config(repo_root: Path, *, allow_gh_cli: bool = True) -> dict[str, str]:
    """
    静默读取 GitHub 配置与 Token。
    优先级：
    1. 环境变量（TRACKING_HARNESS_GITHUB_TOKEN / GITHUB_TOKEN / GH_TOKEN / GITHUB_REPOSITORY）
    2. .env.autopilot.local（支持纯 Token 或 KEY=VALUE，自动忽略旧 glpat- 前缀值）
    3. git remote origin 自动解析 repository；gh auth token 自动回退凭证
    """
    cfg = {
        "api_url": DEFAULT_API_URL,
        "repository": parse_github_repo_from_remote(repo_root) or DEFAULT_REPOSITORY,
        "assets_tag": DEFAULT_ASSETS_TAG,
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
            candidate = lines[0].strip().strip('"').strip("'")
            if _looks_like_github_token(candidate):
                cfg["token"] = candidate
        else:
            for line in lines:
                if "=" not in line:
                    candidate = line.strip().strip('"').strip("'")
                    if not cfg["token"] and _looks_like_github_token(candidate):
                        cfg["token"] = candidate
                    continue
                k, v = line.split("=", 1)
                key = k.strip()
                val = v.strip().strip('"').strip("'")
                if key in ("TRACKING_HARNESS_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN") and _looks_like_github_token(val):
                    cfg["token"] = val
                elif key == "GITHUB_API_URL" and val:
                    cfg["api_url"] = val.rstrip("/")
                elif key == "GITHUB_REPOSITORY" and val:
                    cfg["repository"] = val.strip("/")
                elif key == "AUTOPILOT_ASSETS_TAG" and val:
                    cfg["assets_tag"] = val

    if os.environ.get("GITHUB_API_URL"):
        cfg["api_url"] = os.environ["GITHUB_API_URL"].rstrip("/")
    if os.environ.get("GITHUB_REPOSITORY"):
        cfg["repository"] = os.environ["GITHUB_REPOSITORY"].strip("/")
    if os.environ.get("AUTOPILOT_ASSETS_TAG"):
        cfg["assets_tag"] = os.environ["AUTOPILOT_ASSETS_TAG"].strip()

    env_token = (
        os.environ.get("TRACKING_HARNESS_GITHUB_TOKEN")
        or os.environ.get("GITHUB_TOKEN")
        or os.environ.get("GH_TOKEN")
    )
    if env_token and _looks_like_github_token(env_token):
        cfg["token"] = env_token.strip()

    if not cfg["token"] and allow_gh_cli:
        cfg["token"] = read_gh_cli_token()

    return cfg


def redact(text: str, token: str) -> str:
    if not token:
        return text
    return text.replace(token, "***REDACTED***")


def _extract_label_names(labels: Any) -> list[str]:
    if not isinstance(labels, list):
        return []
    out: list[str] = []
    for item in labels:
        if isinstance(item, dict) and item.get("name"):
            out.append(str(item["name"]))
        elif isinstance(item, str) and item:
            out.append(item)
    return out


class GitHubClient:
    def __init__(
        self,
        repository: str,
        token: str,
        api_url: str = DEFAULT_API_URL,
        assets_tag: str = DEFAULT_ASSETS_TAG,
        timeout: int = 30,
    ):
        if not token:
            raise RuntimeError(
                "未找到 GitHub Token：请先运行 `gh auth login`，或设置 GITHUB_TOKEN / 写入 .env.autopilot.local。"
            )
        if "/" not in repository.strip("/"):
            raise ValueError(f"非法 GitHub 仓库标识: {repository}，应为 owner/repo 格式")
        self.repository = repository.strip("/")
        self.owner, self.repo = self.repository.split("/", 1)
        self.api_url = api_url.rstrip("/")
        self.assets_tag = assets_tag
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
        full_url: str | None = None,
    ) -> Any:
        url = full_url if full_url else f"{self.api_url}{api_path}"
        if params:
            clean = {k: v for k, v in params.items() if v is not None and v != ""}
            if clean:
                sep = "&" if "?" in url else "?"
                url = f"{url}{sep}{urllib.parse.urlencode(clean, doseq=True)}"

        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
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
                redact(f"GitHub API HTTP {exc.code} {method} {api_path}: {err_body}", self._token)
            ) from None
        except urllib.error.URLError as exc:
            raise RuntimeError(
                redact(f"GitHub API 网络错误 {method} {api_path}: {exc.reason}", self._token)
            ) from None

    def _paginate(
        self,
        api_path: str,
        params: dict[str, Any] | None = None,
        per_page: int = 100,
        max_pages: int = 10,
    ) -> list[dict[str, Any]]:
        results: list[dict[str, Any]] = []
        base_params = dict(params or {})
        base_params["per_page"] = min(max(1, per_page), 100)
        for page in range(1, max_pages + 1):
            base_params["page"] = page
            chunk = self._request("GET", api_path, base_params)
            if not isinstance(chunk, list) or not chunk:
                break
            results.extend(chunk)
            if len(chunk) < base_params["per_page"]:
                break
        return results

    def _graphql(self, query: str, variables: dict[str, Any] | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"query": query}
        if variables:
            payload["variables"] = variables
        res = self._request("POST", "/graphql", json_body=payload)
        if res.get("errors"):
            raise RuntimeError(redact(f"GitHub GraphQL 错误: {json.dumps(res['errors'], ensure_ascii=False)}", self._token))
        return res.get("data") or {}

    def get_repo(self) -> dict[str, Any]:
        return self._request("GET", f"/repos/{self.repository}")

    def get_user(self) -> dict[str, Any]:
        return self._request("GET", "/user")

    def list_labels(self) -> list[dict[str, Any]]:
        return self._paginate(f"/repos/{self.repository}/labels")

    def ensure_labels(self) -> dict[str, Any]:
        existing = {lbl["name"] for lbl in self.list_labels()}
        created: list[str] = []
        skipped: list[str] = []
        for spec in STANDARD_LABELS:
            if spec["name"] in existing:
                skipped.append(spec["name"])
                continue
            self._request("POST", f"/repos/{self.repository}/labels", json_body=spec)
            created.append(spec["name"])
        return {"created": created, "existing": skipped}

    def list_issues(
        self,
        state: str = "open",
        labels: str | None = None,
        per_page: int = 100,
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {
            "state": state,
            "sort": "created",
            "direction": "asc",
        }
        if labels:
            params["labels"] = labels
        raw = self._paginate(f"/repos/{self.repository}/issues", params, per_page=per_page)
        # GitHub Issues API 会一并返回 Pull Request（含 pull_request 字段），必须剔除
        issues: list[dict[str, Any]] = []
        for item in raw:
            if "pull_request" in item:
                continue
            item_copy = dict(item)
            item_copy["label_names"] = _extract_label_names(item.get("labels"))
            issues.append(item_copy)
        return issues

    def get_issue(self, number: int) -> dict[str, Any]:
        issue = self._request("GET", f"/repos/{self.repository}/issues/{number}")
        comments = self._paginate(
            f"/repos/{self.repository}/issues/{number}/comments",
            per_page=100,
        )
        return {
            "number": issue["number"],
            "title": issue["title"],
            "state": issue["state"],
            "labels": _extract_label_names(issue.get("labels")),
            "body": issue.get("body") or "",
            "html_url": issue.get("html_url", ""),
            "created_at": issue.get("created_at", ""),
            "updated_at": issue.get("updated_at", ""),
            "comments": [
                {
                    "id": c["id"],
                    "author": (c.get("user") or {}).get("login", ""),
                    "body": c.get("body", ""),
                    "created_at": c.get("created_at", ""),
                }
                for c in comments
            ],
        }

    def add_issue_comment(self, number: int, body: str) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/repos/{self.repository}/issues/{number}/comments",
            json_body={"body": body},
        )

    def update_issue(self, number: int, **fields: Any) -> dict[str, Any]:
        return self._request(
            "PATCH",
            f"/repos/{self.repository}/issues/{number}",
            json_body=fields,
        )

    def create_issue_idempotent(
        self,
        title: str,
        body: str,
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
            open_issues = self.list_issues(state="open", per_page=100)
            for item in open_issues:
                desc = item.get("body") or ""
                if f"autopilot-fingerprint: {fp_hash}" in desc:
                    note_body = (
                        f"🔁 **Autopilot 巡检再次复现此问题**（指纹 `{fp_hash}`）\n\n"
                        f"未重复新建 Issue，补充本次发现摘要：\n\n{body[:1800]}"
                    )
                    self.add_issue_comment(item["number"], note_body)
                    return {
                        "action": "deduplicated",
                        "number": item["number"],
                        "html_url": item.get("html_url", ""),
                        "fingerprint": fp_hash,
                    }

        full_body = f"{body.rstrip()}\n\n{fp_marker}\n" if fp_marker else body
        unique_labels = list(dict.fromkeys(labels))
        created = self._request(
            "POST",
            f"/repos/{self.repository}/issues",
            json_body={
                "title": title,
                "body": full_body,
                "labels": unique_labels,
            },
        )
        return {
            "action": "created",
            "number": created["number"],
            "html_url": created.get("html_url", ""),
            "labels": _extract_label_names(created.get("labels")),
            "fingerprint": fp_hash,
        }

    def transition_issue(self, number: int, target_state: str, comment: str | None = None) -> dict[str, Any]:
        target_label = f"autopilot::{target_state}"
        if target_label not in STATE_LABELS:
            raise ValueError(f"非法状态: {target_state}，可选: ready / in-progress / in-review / blocked")

        issue = self._request("GET", f"/repos/{self.repository}/issues/{number}")
        current_labels = _extract_label_names(issue.get("labels"))
        next_labels = [lbl for lbl in current_labels if lbl not in STATE_LABELS]
        next_labels.append(target_label)
        updated = self.update_issue(number, labels=list(dict.fromkeys(next_labels)))
        if comment:
            self.add_issue_comment(number, comment)
        return {
            "number": updated["number"],
            "state_label": target_label,
            "labels": _extract_label_names(updated.get("labels")),
            "html_url": updated.get("html_url", ""),
        }

    def claim_issue(self, number: int, worker: str) -> dict[str, Any]:
        issue = self._request("GET", f"/repos/{self.repository}/issues/{number}")
        if issue.get("state") != "open":
            return {"claimed": False, "reason": f"Issue #{number} 当前状态为 {issue.get('state')}"}
        labels = set(_extract_label_names(issue.get("labels")))
        if "autopilot::in-progress" in labels:
            return {"claimed": False, "reason": f"Issue #{number} 已被其他任务认领 (autopilot::in-progress)"}
        if "autopilot::in-review" in labels:
            return {"claimed": False, "reason": f"Issue #{number} 正在等待 PR 审批 (autopilot::in-review)"}
        res = self.transition_issue(
            number,
            "in-progress",
            comment=f"🤖 **Autopilot Worker `{worker}` 已认领此 Issue**，准备在隔离 worktree 中开发与全栈验证。",
        )
        return {"claimed": True, **res}

    def ensure_assets_release(self, *, draft: bool = False) -> dict[str, Any]:
        """查找或幂等创建用于托管 Autopilot 截图附件的 Release（默认 tag: autopilot-assets, prerelease=True）。"""
        releases = self._paginate(f"/repos/{self.repository}/releases", per_page=100)
        for rel in releases:
            if rel.get("tag_name") == self.assets_tag:
                return rel

        repo_info = self.get_repo()
        default_branch = repo_info.get("default_branch") or "main"
        created = self._request(
            "POST",
            f"/repos/{self.repository}/releases",
            json_body={
                "tag_name": self.assets_tag,
                "target_commitish": default_branch,
                "name": "Autopilot Assets",
                "body": "Tracking Harness Autopilot 无人值守巡检与验证截图附件托管区。",
                "draft": draft,
                "prerelease": not draft,
            },
        )
        return created

    def upload_asset(self, file_path: Path, *, draft: bool = False, asset_name: str = "") -> dict[str, Any]:
        """上传截图或附件至 autopilot-assets Release，自动生成防冲突文件名。"""
        if not file_path.is_file():
            raise FileNotFoundError(f"上传文件不存在: {file_path}")

        file_bytes = file_path.read_bytes()
        release = self.ensure_assets_release(draft=draft)
        upload_template = str(release.get("upload_url") or "")
        if not upload_template:
            raise RuntimeError(f"Release {self.assets_tag} 未返回 upload_url")

        upload_base = upload_template.split("{", 1)[0]
        if not asset_name:
            short_sha = hashlib.sha1(file_bytes).hexdigest()[:8]
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", file_path.name)
            asset_name = f"{stamp}-{short_sha}-{safe_name}"

        mime = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
        encoded_name = urllib.parse.quote(asset_name, safe=".-_")
        upload_url = f"{upload_base}?name={encoded_name}"

        res = self._request(
            "POST",
            "/releases/assets",
            raw_body=file_bytes,
            content_type=mime,
            full_url=upload_url,
        )
        browser_url = res.get("browser_download_url", "")
        api_asset_url = res.get("url", "")
        target_url = browser_url or api_asset_url
        is_image = mime.startswith("image/")
        md = f"![{file_path.stem}]({target_url})" if is_image else f"[{file_path.name}]({target_url})"
        return {
            "id": res.get("id"),
            "name": res.get("name", asset_name),
            "release_id": release.get("id"),
            "release_tag": self.assets_tag,
            "draft": bool(release.get("draft", draft)),
            "url": api_asset_url,
            "browser_download_url": browser_url,
            "release_html_url": release.get("html_url", ""),
            "markdown": md,
        }

    def create_or_update_pr(
        self,
        source_branch: str,
        target_branch: str,
        title: str,
        body: str,
        labels: list[str],
    ) -> dict[str, Any]:
        existing = self._request(
            "GET",
            f"/repos/{self.repository}/pulls",
            {"state": "open", "head": f"{self.owner}:{source_branch}", "per_page": 20},
        )
        unique_labels = list(dict.fromkeys(labels))
        if existing:
            pr = existing[0]
            updated = self._request(
                "PATCH",
                f"/repos/{self.repository}/pulls/{pr['number']}",
                json_body={"title": title, "body": body},
            )
            if unique_labels:
                self.update_issue(pr["number"], labels=unique_labels)
            return {
                "action": "updated",
                "number": updated["number"],
                "html_url": updated.get("html_url", ""),
                "head_branch": (updated.get("head") or {}).get("ref", source_branch),
                "base_branch": (updated.get("base") or {}).get("ref", target_branch),
                "state": updated.get("state", ""),
            }

        created = self._request(
            "POST",
            f"/repos/{self.repository}/pulls",
            json_body={
                "head": source_branch,
                "base": target_branch,
                "title": title,
                "body": body,
            },
        )
        if unique_labels:
            self.update_issue(created["number"], labels=unique_labels)
        return {
            "action": "created",
            "number": created["number"],
            "html_url": created.get("html_url", ""),
            "head_branch": (created.get("head") or {}).get("ref", source_branch),
            "base_branch": (created.get("base") or {}).get("ref", target_branch),
            "state": created.get("state", ""),
        }

    def list_prs(self, state: str = "open", labels: str | None = None, per_page: int = 50) -> list[dict[str, Any]]:
        api_state = "closed" if state == "merged" else state
        items = self._paginate(
            f"/repos/{self.repository}/pulls",
            {"state": api_state, "sort": "updated", "direction": "desc"},
            per_page=per_page,
        )
        required_labels = [x.strip() for x in (labels or "").split(",") if x.strip()]
        out: list[dict[str, Any]] = []
        for m in items:
            merged_at = m.get("merged_at")
            is_merged = bool(merged_at)
            if state == "merged" and not is_merged:
                continue
            item_labels = _extract_label_names(m.get("labels"))
            if required_labels and not all(lbl in item_labels for lbl in required_labels):
                continue

            has_conflicts = False
            if m.get("state") == "open":
                detail = self._request("GET", f"/repos/{self.repository}/pulls/{m['number']}")
                has_conflicts = detail.get("mergeable") is False or detail.get("mergeable_state") == "dirty"

            out.append(
                {
                    "number": m["number"],
                    "title": m["title"],
                    "state": "merged" if is_merged else m["state"],
                    "merged": is_merged,
                    "head_branch": (m.get("head") or {}).get("ref", ""),
                    "base_branch": (m.get("base") or {}).get("ref", ""),
                    "labels": item_labels,
                    "html_url": m.get("html_url", ""),
                    "has_conflicts": has_conflicts,
                    "body": m.get("body") or "",
                    "updated_at": m.get("updated_at", ""),
                }
            )
        return out

    def get_pr_discussions(self, number: int) -> dict[str, Any]:
        """拉取 PR 的行级 Review Threads（含 isResolved）、Review 摘要及普通 PR 评论。"""
        query = """
        query($owner: String!, $repo: String!, $number: Int!) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              number
              title
              url
              reviewThreads(first: 100) {
                nodes {
                  id
                  isResolved
                  isOutdated
                  path
                  line
                  comments(first: 50) {
                    nodes {
                      id
                      databaseId
                      author { login }
                      body
                      createdAt
                    }
                  }
                }
              }
              reviews(first: 50) {
                nodes {
                  id
                  author { login }
                  state
                  body
                  submittedAt
                }
              }
              comments(first: 50) {
                nodes {
                  id
                  databaseId
                  author { login }
                  body
                  createdAt
                }
              }
            }
          }
        }
        """
        data = self._graphql(query, {"owner": self.owner, "repo": self.repo, "number": number})
        pr = ((data.get("repository") or {}).get("pullRequest")) or {}

        review_threads: list[dict[str, Any]] = []
        for thread in ((pr.get("reviewThreads") or {}).get("nodes") or []):
            comments = [
                {
                    "id": c.get("id"),
                    "database_id": c.get("databaseId"),
                    "author": (c.get("author") or {}).get("login", ""),
                    "body": c.get("body", ""),
                    "created_at": c.get("createdAt", ""),
                }
                for c in ((thread.get("comments") or {}).get("nodes") or [])
            ]
            review_threads.append(
                {
                    "id": thread.get("id"),
                    "resolvable": True,
                    "resolved": bool(thread.get("isResolved", False)),
                    "outdated": bool(thread.get("isOutdated", False)),
                    "path": thread.get("path"),
                    "line": thread.get("line"),
                    "comments": comments,
                }
            )

        reviews = [
            {
                "id": r.get("id"),
                "author": (r.get("author") or {}).get("login", ""),
                "state": r.get("state", ""),
                "body": r.get("body", ""),
                "submitted_at": r.get("submittedAt", ""),
            }
            for r in ((pr.get("reviews") or {}).get("nodes") or [])
            if (r.get("body") or "").strip() or r.get("state") == "CHANGES_REQUESTED"
        ]

        issue_comments = [
            {
                "id": c.get("id"),
                "database_id": c.get("databaseId"),
                "author": (c.get("author") or {}).get("login", ""),
                "body": c.get("body", ""),
                "created_at": c.get("createdAt", ""),
            }
            for c in ((pr.get("comments") or {}).get("nodes") or [])
        ]

        return {
            "number": pr.get("number", number),
            "title": pr.get("title", ""),
            "html_url": pr.get("url", ""),
            "review_threads": review_threads,
            "reviews": reviews,
            "comments": issue_comments,
        }

    def reply_pr_discussion(self, number: int, thread_id: str, body: str) -> dict[str, Any]:
        if thread_id:
            mutation = """
            mutation($threadId: ID!, $body: String!) {
              addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $threadId, body: $body}) {
                comment {
                  id
                  databaseId
                  url
                }
              }
            }
            """
            data = self._graphql(mutation, {"threadId": thread_id, "body": body})
            comment = (data.get("addPullRequestReviewThreadReply") or {}).get("comment") or {}
            return {
                "ok": True,
                "mode": "review_thread_reply",
                "comment_id": comment.get("id"),
                "database_id": comment.get("databaseId"),
                "html_url": comment.get("url", ""),
            }

        res = self.add_issue_comment(number, body)
        return {
            "ok": True,
            "mode": "pr_comment",
            "comment_id": res.get("id"),
            "html_url": res.get("html_url", ""),
        }


def read_text_arg(inline: str | None, file_path: str | None) -> str:
    if file_path:
        return Path(file_path).read_text(encoding="utf-8")
    return inline or ""


def sort_issues_by_priority(issues: list[dict[str, Any]]) -> list[dict[str, Any]]:
    def key_fn(item: dict[str, Any]) -> tuple[int, str]:
        labels = item.get("label_names") or _extract_label_names(item.get("labels"))
        rank = 99
        for lbl in labels:
            if lbl in PRIORITY_RANK:
                rank = min(rank, PRIORITY_RANK[lbl])
        return (rank, item.get("created_at", ""))

    return sorted(issues, key=key_fn)


def extract_fingerprint(body: str) -> str:
    match = re.search(r"autopilot-fingerprint:\s*([0-9a-f]{8,40})", body or "")
    return match.group(1) if match else ""


def _add_number_arg(subparser: argparse.ArgumentParser) -> None:
    subparser.add_argument("--number", "--iid", dest="number", type=int, required=True, help="GitHub Issue / PR 编号")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Tracking Harness GitHub Autopilot CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_auth = sub.add_parser("auth-check", help="校验 GitHub 连通性与权限，可选初始化标准标签")
    p_auth.add_argument("--ensure-labels", action="store_true")

    p_list = sub.add_parser("issue-list", help="拉取 Issue 队列与存量统计")
    p_list.add_argument("--state", default="open", choices=["open", "closed", "all"])
    p_list.add_argument("--label", default="")
    p_list.add_argument("--limit", type=int, default=50)

    p_get = sub.add_parser("issue-get", help="查看单个 Issue 详情及评论")
    _add_number_arg(p_get)

    p_create = sub.add_parser("issue-create", help="带指纹去重创建 Issue")
    p_create.add_argument("--title", required=True)
    p_create.add_argument("--body", default="")
    p_create.add_argument("--body-file", default="")
    p_create.add_argument("--labels", default="autopilot::ready")
    p_create.add_argument("--fingerprint", default="")
    p_create.add_argument("--allow-duplicate", action="store_true")

    p_claim = sub.add_parser("issue-claim", help="原子认领 Issue")
    _add_number_arg(p_claim)
    p_claim.add_argument("--worker", default="antigravity-solver")

    p_trans = sub.add_parser("issue-transition", help="切换 Issue 状态标签")
    _add_number_arg(p_trans)
    p_trans.add_argument("--to", required=True, choices=["ready", "in-progress", "in-review", "blocked"])
    p_trans.add_argument("--comment", default="")
    p_trans.add_argument("--comment-file", default="")

    p_comment = sub.add_parser("issue-comment", help="在 Issue 下追加评论")
    _add_number_arg(p_comment)
    p_comment.add_argument("--body", default="")
    p_comment.add_argument("--body-file", default="")

    p_upload = sub.add_parser("upload-asset", help="上传截图/附件到 autopilot-assets Release 并返回 Markdown 链接")
    p_upload.add_argument("--file", required=True)
    p_upload.add_argument("--name", default="")
    p_upload.add_argument("--draft", action="store_true", help="创建 Release 时使用 draft 模式（默认使用 prerelease 以生成稳定 tag 下载路由）")

    p_pr = sub.add_parser("pr-create", help="幂等创建或更新 Pull Request")
    p_pr.add_argument("--source-branch", required=True)
    p_pr.add_argument("--target-branch", default="main")
    p_pr.add_argument("--title", required=True)
    p_pr.add_argument("--body", default="")
    p_pr.add_argument("--body-file", default="")
    p_pr.add_argument("--labels", default="autopilot::in-review")
    p_pr.add_argument("--issue-number", "--issue-iid", dest="issue_number", type=int, default=0)

    p_pr_list = sub.add_parser("pr-list-active", help="拉取 Autopilot 相关 Pull Request")
    p_pr_list.add_argument("--state", default="open", choices=["open", "merged", "closed", "all"])
    p_pr_list.add_argument("--label", default="")

    p_pr_disc = sub.add_parser("pr-discussions", help="拉取 PR 审查线程与评论（用于响应人工 Review）")
    _add_number_arg(p_pr_disc)

    p_pr_reply = sub.add_parser("pr-reply", help="回复 PR Review 线程或发表 PR 评论")
    _add_number_arg(p_pr_reply)
    p_pr_reply.add_argument("--thread-id", "--discussion-id", dest="thread_id", default="")
    p_pr_reply.add_argument("--body", default="")
    p_pr_reply.add_argument("--body-file", default="")

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    repo_root = find_repo_root()
    cfg = load_config(repo_root)
    client = GitHubClient(
        repository=cfg["repository"],
        token=cfg["token"],
        api_url=cfg["api_url"],
        assets_tag=cfg["assets_tag"],
    )

    if args.command == "auth-check":
        repo = client.get_repo()
        user = client.get_user()
        result: dict[str, Any] = {
            "ok": True,
            "api_url": cfg["api_url"],
            "repository": {
                "id": repo.get("id"),
                "full_name": repo.get("full_name"),
                "private": repo.get("private"),
                "default_branch": repo.get("default_branch"),
                "has_issues": repo.get("has_issues"),
                "html_url": repo.get("html_url"),
            },
            "identity": {
                "login": user.get("login"),
                "name": user.get("name"),
                "id": user.get("id"),
            },
        }
        if args.ensure_labels:
            result["labels"] = client.ensure_labels()
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-list":
        all_open = client.list_issues(state="open", per_page=100)
        counts = {
            "ready": sum(1 for i in all_open if "autopilot::ready" in i.get("label_names", [])),
            "in_progress": sum(1 for i in all_open if "autopilot::in-progress" in i.get("label_names", [])),
            "in_review": sum(1 for i in all_open if "autopilot::in-review" in i.get("label_names", [])),
            "blocked": sum(1 for i in all_open if "autopilot::blocked" in i.get("label_names", [])),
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
                            "number": i["number"],
                            "title": i["title"],
                            "state": i["state"],
                            "labels": i.get("label_names", []),
                            "fingerprint": extract_fingerprint(i.get("body") or ""),
                            "html_url": i.get("html_url", ""),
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
        print(json.dumps(client.get_issue(args.number), ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-create":
        body = read_text_arg(args.body, args.body_file)
        labels = [x.strip() for x in args.labels.split(",") if x.strip()]
        if not any(lbl in STATE_LABELS for lbl in labels):
            labels.insert(0, "autopilot::ready")
        res = client.create_issue_idempotent(
            title=args.title,
            body=body,
            labels=labels,
            fingerprint=args.fingerprint or None,
            allow_duplicate=args.allow_duplicate,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-claim":
        print(json.dumps(client.claim_issue(args.number, args.worker), ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-transition":
        comment = read_text_arg(args.comment, args.comment_file) or None
        print(json.dumps(client.transition_issue(args.number, args.to, comment), ensure_ascii=False, indent=2))
        return 0

    if args.command == "issue-comment":
        body = read_text_arg(args.body, args.body_file)
        res = client.add_issue_comment(args.number, body)
        print(json.dumps({"ok": True, "comment_id": res.get("id")}, ensure_ascii=False, indent=2))
        return 0

    if args.command == "upload-asset":
        res = client.upload_asset(Path(args.file), draft=args.draft, asset_name=args.name)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "pr-create":
        body = read_text_arg(args.body, args.body_file)
        if args.issue_number and f"#{args.issue_number}" not in body:
            body = f"Closes #{args.issue_number}\n\n{body}"
        labels = [x.strip() for x in args.labels.split(",") if x.strip()]
        res = client.create_or_update_pr(
            source_branch=args.source_branch,
            target_branch=args.target_branch,
            title=args.title,
            body=body,
            labels=labels,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "pr-list-active":
        print(
            json.dumps(
                client.list_prs(state=args.state, labels=args.label or None),
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if args.command == "pr-discussions":
        print(json.dumps(client.get_pr_discussions(args.number), ensure_ascii=False, indent=2))
        return 0

    if args.command == "pr-reply":
        body = read_text_arg(args.body, args.body_file)
        res = client.reply_pr_discussion(args.number, args.thread_id, body)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise SystemExit(1)
