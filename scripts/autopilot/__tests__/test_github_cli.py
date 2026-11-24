#!/usr/bin/env python3
"""
GitHub Autopilot CLI 工具的单元测试套件。

@author ding.shichen
"""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

AUTOPILOT_DIR = Path(__file__).resolve().parents[1]
if str(AUTOPILOT_DIR) not in sys.path:
    sys.path.insert(0, str(AUTOPILOT_DIR))

import github_cli  # noqa: E402


class _FakeHttpResponse:
    def __init__(self, body: object) -> None:
        self._raw = json.dumps(body, ensure_ascii=False).encode("utf-8")

    def read(self) -> bytes:
        return self._raw

    def __enter__(self) -> "_FakeHttpResponse":
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        return False


class ConfigAndAuthTests(unittest.TestCase):
    def test_load_config_ignores_gitlab_pat_and_falls_back_to_gh_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".env.autopilot.local").write_text(
                "TRACKING_HARNESS_GITLAB_TOKEN=glpat-legacy-token\n"
                "GITHUB_REPOSITORY=dingshichen/tracking-harness\n",
                encoding="utf-8",
            )
            with mock.patch.dict(os.environ, {}, clear=True):
                with mock.patch("github_cli.parse_github_repo_from_remote", return_value=""):
                    with mock.patch("github_cli.read_gh_cli_token", return_value="gho_cli_token"):
                        cfg = github_cli.load_config(root)

        self.assertEqual(cfg["repository"], "dingshichen/tracking-harness")
        self.assertEqual(cfg["token"], "gho_cli_token")

    def test_load_config_prefers_env_token_over_local_and_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".env.autopilot.local").write_text("GITHUB_TOKEN=ghp_local\n", encoding="utf-8")
            with mock.patch.dict(os.environ, {"TRACKING_HARNESS_GITHUB_TOKEN": "ghp_env"}, clear=True):
                with mock.patch("github_cli.read_gh_cli_token", return_value="gho_cli"):
                    cfg = github_cli.load_config(root)

        self.assertEqual(cfg["token"], "ghp_env")

    def test_redact_masks_token(self) -> None:
        self.assertEqual(github_cli.redact("Bearer secret_123 failed", "secret_123"), "Bearer ***REDACTED*** failed")

    def test_find_repo_root_resolves_main_repo_from_worktrees(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            main_repo = base / "repo"
            (main_repo / ".git" / "worktrees" / "wt1").mkdir(parents=True)
            (main_repo / ".agents" / "skills").mkdir(parents=True)
            (main_repo / ".env.autopilot.local").write_text("GITHUB_TOKEN=ghp_main\n", encoding="utf-8")

            claude_wt = main_repo / ".claude" / "worktrees" / "friendly-hypatia"
            (claude_wt / ".agents" / "skills").mkdir(parents=True)
            (claude_wt / ".git").write_text(
                f"gitdir: {main_repo / '.git' / 'worktrees' / 'wt1'}\n",
                encoding="utf-8",
            )

            external_wt = base / "external-wt"
            (external_wt / ".agents" / "skills").mkdir(parents=True)
            (external_wt / ".git").write_text(
                f"gitdir: {main_repo / '.git' / 'worktrees' / 'wt1'}\n",
                encoding="utf-8",
            )

            with mock.patch.dict(os.environ, {}, clear=True):
                with mock.patch("pathlib.Path.cwd", return_value=claude_wt):
                    self.assertEqual(github_cli.find_repo_root(), main_repo)
                with mock.patch("pathlib.Path.cwd", return_value=external_wt):
                    self.assertEqual(github_cli.find_repo_root(), main_repo)


class GitHubClientTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = github_cli.GitHubClient("dingshichen/tracking-harness", "ghp_test_token")

    def test_list_issues_filters_out_pull_requests(self) -> None:
        fake_page = [
            {
                "number": 1,
                "title": "Real Issue",
                "state": "open",
                "labels": [{"name": "autopilot::ready"}, {"name": "priority::P1"}],
                "body": "desc",
                "html_url": "https://github.com/dingshichen/tracking-harness/issues/1",
                "created_at": "2026-11-19T01:00:00Z",
            },
            {
                "number": 2,
                "title": "Pull Request disguised in /issues",
                "state": "open",
                "labels": [{"name": "autopilot::in-review"}],
                "pull_request": {"url": "https://api.github.com/repos/dingshichen/tracking-harness/pulls/2"},
            },
        ]
        with mock.patch.object(self.client, "_paginate", return_value=fake_page):
            issues = self.client.list_issues(state="open")

        self.assertEqual(len(issues), 1)
        self.assertEqual(issues[0]["number"], 1)
        self.assertEqual(issues[0]["label_names"], ["autopilot::ready", "priority::P1"])

    def test_create_issue_idempotent_deduplicates_by_fingerprint(self) -> None:
        fp = "ux:composer:clear-missing"
        import hashlib

        fp_hash = hashlib.sha1(fp.encode("utf-8")).hexdigest()[:16]
        existing = [
            {
                "number": 7,
                "body": f"问题描述\n\n<!-- autopilot-fingerprint: {fp_hash} ({fp}) -->\n",
                "html_url": "https://github.com/dingshichen/tracking-harness/issues/7",
                "label_names": ["autopilot::ready"],
            }
        ]
        with mock.patch.object(self.client, "list_issues", return_value=existing):
            with mock.patch.object(self.client, "add_issue_comment") as mock_comment:
                res = self.client.create_issue_idempotent(
                    title="重复问题",
                    body="新发现摘要",
                    labels=["autopilot::ready"],
                    fingerprint=fp,
                )

        self.assertEqual(res["action"], "deduplicated")
        self.assertEqual(res["number"], 7)
        mock_comment.assert_called_once()

    def test_claim_issue_transitions_state_and_prevents_double_claim(self) -> None:
        with mock.patch.object(
            self.client,
            "_request",
            return_value={"number": 4, "state": "open", "labels": [{"name": "autopilot::in-progress"}]},
        ):
            conflict = self.client.claim_issue(4, "worker-a")
        self.assertFalse(conflict["claimed"])

        responses = [
            {"number": 4, "state": "open", "labels": [{"name": "autopilot::ready"}, {"name": "priority::P1"}]},
            {"number": 4, "state": "open", "labels": [{"name": "autopilot::ready"}, {"name": "priority::P1"}]},
            {
                "number": 4,
                "labels": [{"name": "priority::P1"}, {"name": "autopilot::in-progress"}],
                "html_url": "https://github.com/dingshichen/tracking-harness/issues/4",
            },
            {"id": 99},
        ]
        with mock.patch.object(self.client, "_request", side_effect=responses) as mock_req:
            ok_res = self.client.claim_issue(4, "worker-a")

        self.assertTrue(ok_res["claimed"])
        self.assertEqual(ok_res["state_label"], "autopilot::in-progress")
        patch_call = mock_req.call_args_list[2]
        self.assertEqual(patch_call.args[0], "PATCH")
        self.assertEqual(patch_call.kwargs["json_body"]["labels"], ["priority::P1", "autopilot::in-progress"])

    def test_create_or_update_pr_sets_labels_after_create(self) -> None:
        calls: list[tuple] = []

        def fake_req(method, api_path, params=None, json_body=None, **kwargs):
            calls.append((method, api_path, json_body))
            if method == "GET" and api_path.endswith("/pulls"):
                return []
            if method == "POST" and api_path.endswith("/pulls"):
                return {
                    "number": 9,
                    "html_url": "https://github.com/dingshichen/tracking-harness/pull/9",
                    "head": {"ref": "auto/issue-1-fix"},
                    "base": {"ref": "main"},
                    "state": "open",
                }
            if method == "PATCH" and api_path.endswith("/issues/9"):
                return {"number": 9}
            raise AssertionError(f"Unexpected call: {method} {api_path}")

        with mock.patch.object(self.client, "_request", side_effect=fake_req):
            res = self.client.create_or_update_pr(
                source_branch="auto/issue-1-fix",
                target_branch="main",
                title="fix: test (#1)",
                body="Closes #1",
                labels=["autopilot::in-review"],
            )

        self.assertEqual(res["action"], "created")
        self.assertEqual(res["number"], 9)
        self.assertEqual(calls[2], ("PATCH", "/repos/dingshichen/tracking-harness/issues/9", {"labels": ["autopilot::in-review"]}))

    def test_list_prs_distinguishes_merged_from_closed(self) -> None:
        raw_closed = [
            {
                "number": 5,
                "title": "Merged PR",
                "state": "closed",
                "merged_at": "2026-11-19T07:00:00Z",
                "head": {"ref": "auto/issue-1-fix"},
                "base": {"ref": "main"},
                "labels": [{"name": "autopilot::in-review"}],
                "html_url": "https://github.com/dingshichen/tracking-harness/pull/5",
                "updated_at": "2026-11-19T07:00:00Z",
            },
            {
                "number": 6,
                "title": "Aborted PR",
                "state": "closed",
                "merged_at": None,
                "head": {"ref": "auto/issue-2-aborted"},
                "base": {"ref": "main"},
                "labels": [{"name": "autopilot::in-review"}],
                "html_url": "https://github.com/dingshichen/tracking-harness/pull/6",
                "updated_at": "2026-11-19T07:10:00Z",
            },
        ]
        with mock.patch.object(self.client, "_paginate", return_value=raw_closed):
            merged = self.client.list_prs(state="merged", labels="autopilot::in-review")

        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["number"], 5)
        self.assertTrue(merged[0]["merged"])
        self.assertEqual(merged[0]["state"], "merged")

    def test_pr_discussions_and_reply_use_graphql(self) -> None:
        graphql_resp = {
            "repository": {
                "pullRequest": {
                    "number": 9,
                    "title": "fix: composer",
                    "url": "https://github.com/dingshichen/tracking-harness/pull/9",
                    "reviewThreads": {
                        "nodes": [
                            {
                                "id": "PRRT_abc123",
                                "isResolved": False,
                                "isOutdated": False,
                                "path": "packages/ui/src/components/ComposerDock.tsx",
                                "line": 42,
                                "comments": {
                                    "nodes": [
                                        {
                                            "id": "PRRC_1",
                                            "databaseId": 1001,
                                            "author": {"login": "dingshichen"},
                                            "body": "这里需要处理 Enter 键边界",
                                            "createdAt": "2026-11-19T09:00:00Z",
                                        }
                                    ]
                                },
                            }
                        ]
                    },
                    "reviews": {"nodes": []},
                    "comments": {"nodes": []},
                }
            }
        }
        with mock.patch.object(self.client, "_graphql", return_value=graphql_resp):
            disc = self.client.get_pr_discussions(9)

        self.assertEqual(len(disc["review_threads"]), 1)
        self.assertEqual(disc["review_threads"][0]["id"], "PRRT_abc123")
        self.assertFalse(disc["review_threads"][0]["resolved"])

        with mock.patch.object(
            self.client,
            "_graphql",
            return_value={
                "addPullRequestReviewThreadReply": {
                    "comment": {"id": "PRRC_2", "databaseId": 1002, "url": "https://github.com/...#discussion_r1002"}
                }
            },
        ) as mock_gql:
            reply_res = self.client.reply_pr_discussion(9, "PRRT_abc123", "已修复并补充单测")

        self.assertTrue(reply_res["ok"])
        self.assertEqual(reply_res["mode"], "review_thread_reply")
        mock_gql.assert_called_once()

    def test_upload_asset_creates_release_when_missing_and_uploads_binary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            img_path = Path(tmp) / "shot.png"
            img_path.write_bytes(b"\x89PNG\r\n\x1a\nfake-png")

            def fake_request(method, api_path, params=None, json_body=None, raw_body=None, content_type=None, full_url=None):
                if method == "GET" and api_path.endswith("/repos/dingshichen/tracking-harness"):
                    return {"default_branch": "main"}
                if method == "POST" and api_path.endswith("/releases"):
                    return {
                        "id": 777,
                        "tag_name": "autopilot-assets",
                        "draft": False,
                        "prerelease": True,
                        "upload_url": "https://uploads.github.com/repos/dingshichen/tracking-harness/releases/777/assets{?name,label}",
                        "html_url": "https://github.com/dingshichen/tracking-harness/releases/tag/autopilot-assets",
                    }
                if method == "POST" and full_url and "uploads.github.com" in full_url:
                    self.assertIn("name=custom-shot.png", full_url)
                    self.assertEqual(content_type, "image/png")
                    return {
                        "id": 888,
                        "name": "custom-shot.png",
                        "url": "https://api.github.com/repos/dingshichen/tracking-harness/releases/assets/888",
                        "browser_download_url": "https://github.com/dingshichen/tracking-harness/releases/download/autopilot-assets/custom-shot.png",
                    }
                raise AssertionError(f"Unexpected request: {method} {api_path} {full_url}")

            with mock.patch.object(self.client, "_paginate", return_value=[]):
                with mock.patch.object(self.client, "_request", side_effect=fake_request):
                    res = self.client.upload_asset(img_path, asset_name="custom-shot.png")

        self.assertEqual(res["release_tag"], "autopilot-assets")
        self.assertFalse(res["draft"])
        self.assertIn("![shot](", res["markdown"])

    def test_standard_labels_include_admin_and_auth_security(self) -> None:
        names = {item["name"] for item in github_cli.STANDARD_LABELS}
        self.assertIn("area::admin", names)
        self.assertIn("area::auth-security", names)
        self.assertIn("area::control-plane", names)


if __name__ == "__main__":
    unittest.main()
