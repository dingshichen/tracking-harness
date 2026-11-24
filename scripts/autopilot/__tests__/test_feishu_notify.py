#!/usr/bin/env python3
"""
飞书群机器人通知脚本与三套 Skill 消息模板的单元测试套件。

@author ding.shichen
"""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

AUTOPILOT_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = AUTOPILOT_DIR.parents[1]
if str(AUTOPILOT_DIR) not in sys.path:
    sys.path.insert(0, str(AUTOPILOT_DIR))

import feishu_notify  # noqa: E402

EXPECTED_CONFIG = {
    "issue-solver": {
        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/3d9898f5-b20a-4211-8d78-68c44be443ce",
        "keywords": ["issue", "完成", "解决", "代码"],
        "statuses": ("in-review", "blocked", "skipped"),
    },
    "pr-review-responder": {
        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/def1954a-63fd-4395-ad16-5dd52eb4752c",
        "keywords": ["review", "审查", "完成", "issue"],
        "statuses": ("responded", "synced", "blocked"),
    },
    "ux-qa-auditor": {
        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/8c5ded34-2715-4d9a-8d4b-3856709bd17f",
        "keywords": ["issue", "测试", "ui", "ux", "检查", "提交"],
        "statuses": ("passed", "issues-filed", "failed"),
    },
    "control-center-security-auditor": {
        "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/8c5ded34-2715-4d9a-8d4b-3856709bd17f",
        "keywords": ["issue", "测试", "ui", "ux", "检查", "提交"],
        "statuses": ("passed", "issues-filed", "failed"),
    },
}


class _FakeHttpResponse:
    def __init__(self, body: dict) -> None:
        self._raw = json.dumps(body, ensure_ascii=False).encode("utf-8")

    def read(self) -> bytes:
        return self._raw

    def __enter__(self) -> "_FakeHttpResponse":
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        return False


class FeishuTemplatesAndRenderTests(unittest.TestCase):
    def test_templates_match_expected_webhooks_and_keywords(self) -> None:
        for skill, expected in EXPECTED_CONFIG.items():
            tpl = feishu_notify.load_template(REPO_ROOT, skill)
            self.assertEqual(tpl["skill"], skill)
            self.assertEqual(tpl["webhook_url"], expected["webhook_url"])
            self.assertEqual(tpl["required_keywords"], expected["keywords"])
            for st in expected["statuses"]:
                self.assertIn(st, tpl["statuses"])

    def test_all_example_data_and_statuses_render_cleanly_with_keywords(self) -> None:
        for skill, expected in EXPECTED_CONFIG.items():
            tpl = feishu_notify.load_template(REPO_ROOT, skill)
            example = tpl["example_data"]

            for msg_type in ("interactive", "text"):
                payload, meta = feishu_notify.build_payload(tpl, example, msg_type=msg_type)
                self.assertEqual(payload["msg_type"], msg_type)
                self.assertTrue(meta["hit_keywords"], f"{skill} ({msg_type}) 未命中任何关键词")
                self.assertLessEqual(meta["payload_bytes"], feishu_notify.MAX_PAYLOAD_BYTES)
                visible = feishu_notify.extract_visible_text(payload)
                self.assertNotIn("{{", visible)
                self.assertNotIn("}}", visible)

            for status in expected["statuses"]:
                minimal = {"status": status, "summary": f"验证 {status} 状态通知"}
                payload, meta = feishu_notify.build_payload(tpl, minimal, msg_type="interactive")
                self.assertEqual(meta["status"], status)
                self.assertTrue(meta["hit_keywords"], f"{skill}:{status} 最小字段下未命中关键词")
                visible = feishu_notify.extract_visible_text(payload)
                self.assertNotIn("{{", visible)
                self.assertNotIn("None", visible)

    def test_case_sensitive_keyword_fallback_injection(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "ux-qa-auditor")
        # 故意使用大写 UI/UX 且覆盖标题和摘要，触发严格大小写关键词兜底补齐
        payload, meta = feishu_notify.build_payload(
            tpl,
            {"verify_ok": True, "summary": "UI AND UX CHECK DONE"},
            title_override="[CUSTOM] ALL UPPERCASE REPORT",
        )
        visible = feishu_notify.extract_visible_text(payload)
        self.assertTrue(
            any(kw in visible for kw in tpl["required_keywords"]),
            "未在缺失关键词时自动注入兜底关键词",
        )
        self.assertTrue(meta["hit_keywords"])

    def test_literal_braces_in_user_content_are_preserved(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "issue-solver")
        payload, _ = feishu_notify.build_payload(
            tpl,
            {
                "status": "in-review",
                "issue_iid": 9,
                "changes_summary": "修复模板字符串 {{unknown_literal}} 被误删的问题",
                "summary": "已完成代码修复",
            },
        )
        visible = feishu_notify.extract_visible_text(payload)
        self.assertIn("{{unknown_literal}}", visible)

    def test_invalid_url_does_not_produce_broken_markdown_link(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "issue-solver")
        payload, _ = feishu_notify.build_payload(
            tpl,
            {
                "status": "in-review",
                "issue_iid": 3,
                "issue_title": "标题含 [方括号]",
                "issue_url": "not-a-valid-url",
                "summary": "完成修复",
            },
        )
        visible = feishu_notify.extract_visible_text(payload)
        self.assertNotIn("](not-a-valid-url)", visible)
        self.assertIn("#3 标题含 [方括号]", visible)

    def test_payload_size_limit_truncates_huge_content_and_keeps_keyword(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "issue-solver")
        huge_summary = "长日志内容-" * 4000
        payload, meta = feishu_notify.build_payload(
            tpl,
            {"status": "blocked", "issue_iid": 7, "error_reason": huge_summary},
            title_override="无关键词标题",
        )
        raw_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.assertLessEqual(len(raw_bytes), feishu_notify.MAX_PAYLOAD_BYTES)
        self.assertLessEqual(meta["payload_bytes"], feishu_notify.MAX_PAYLOAD_BYTES)
        self.assertTrue(meta["hit_keywords"])

    def test_issue_solver_renders_github_pr_number_display(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "issue-solver")
        payload, _ = feishu_notify.build_payload(
            tpl,
            {
                "status": "in-review",
                "issue_number": 12,
                "issue_title": "修复输入框清空问题",
                "issue_url": "https://github.com/dingshichen/tracking-harness/issues/12",
                "pr_number": 18,
                "pr_url": "https://github.com/dingshichen/tracking-harness/pull/18",
                "summary": "已完成代码修复并提交 PR",
            },
        )
        visible = feishu_notify.extract_visible_text(payload)
        self.assertIn("#18 查看 Pull Request", visible)
        self.assertIn("https://github.com/dingshichen/tracking-harness/pull/18", visible)

    def test_merge_verify_report_for_ux_qa_auditor(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "ux-qa-auditor")
        fake_report = {
            "ok": True,
            "steps": [
                {"name": "build", "ok": True, "durationMs": 2100},
                {"name": "typecheck", "ok": True, "durationMs": 1800},
                {"name": "playwright ux-audit", "ok": True, "durationMs": 9500},
            ],
            "e2eSummary": {
                "consoleErrorsCount": 0,
                "pageErrorsCount": 0,
                "httpErrorsCount": 0,
                "failedRequestsCount": 0,
            },
            "uxWarnings": ["warning-1", "warning-2"],
        }
        with tempfile.TemporaryDirectory() as tmp:
            report_path = Path(tmp) / "verify-report.json"
            report_path.write_text(json.dumps(fake_report, ensure_ascii=False), encoding="utf-8")
            merged = feishu_notify.merge_verify_report({"filed_issues": []}, report_path)

        payload, meta = feishu_notify.build_payload(tpl, merged)
        self.assertEqual(meta["status"], "passed")
        visible = feishu_notify.extract_visible_text(payload)
        self.assertIn("build", visible)
        self.assertIn("uxWarnings=2", visible)
        self.assertIn("本轮未新建或追加 issue", visible)


class FeishuWebhookSendTests(unittest.TestCase):
    def test_is_feishu_response_ok(self) -> None:
        self.assertTrue(feishu_notify.is_feishu_response_ok({"code": 0, "msg": "success"}))
        self.assertTrue(feishu_notify.is_feishu_response_ok({"StatusCode": 0, "StatusMessage": "success"}))
        self.assertFalse(feishu_notify.is_feishu_response_ok({"code": 19024, "msg": "Key Words Not Found"}))
        self.assertFalse(feishu_notify.is_feishu_response_ok({"code": 19024, "StatusCode": 0}))
        self.assertFalse(feishu_notify.is_feishu_response_ok({}))

    def test_send_success_and_headers(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "pr-review-responder")
        payload, _ = feishu_notify.build_payload(tpl, tpl["example_data"])
        captured: dict = {}

        def fake_urlopen(req, timeout=15.0):
            captured["url"] = req.full_url
            captured["method"] = req.get_method()
            captured["headers"] = dict(req.header_items())
            captured["body"] = json.loads(req.data.decode("utf-8"))
            return _FakeHttpResponse({"code": 0, "msg": "success", "StatusCode": 0})

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            resp, sent_payload, fallback_used = feishu_notify.send_with_fallback(
                tpl, tpl["webhook_url"], payload, retries=1
            )

        self.assertEqual(resp["code"], 0)
        self.assertFalse(fallback_used)
        self.assertEqual(captured["url"], EXPECTED_CONFIG["pr-review-responder"]["webhook_url"])
        self.assertEqual(captured["method"], "POST")
        self.assertEqual(sent_payload["msg_type"], "interactive")

    def test_retry_on_transient_url_error(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "issue-solver")
        payload, _ = feishu_notify.build_payload(tpl, tpl["example_data"])
        calls = 0

        def fake_urlopen(req, timeout=15.0):
            nonlocal calls
            calls += 1
            if calls == 1:
                raise urllib.error.URLError("temporary network glitch")
            return _FakeHttpResponse({"code": 0, "msg": "success"})

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            with mock.patch("time.sleep"):
                resp, _, _ = feishu_notify.send_with_fallback(tpl, tpl["webhook_url"], payload, retries=2)

        self.assertEqual(calls, 2)
        self.assertEqual(resp["code"], 0)

    def test_card_9499_falls_back_to_text_payload(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "ux-qa-auditor")
        payload, _ = feishu_notify.build_payload(tpl, tpl["example_data"])
        sent_types: list[str] = []

        def fake_urlopen(req, timeout=15.0):
            body = json.loads(req.data.decode("utf-8"))
            sent_types.append(body["msg_type"])
            if body["msg_type"] == "interactive":
                return _FakeHttpResponse({"code": 9499, "msg": "Bad Request"})
            return _FakeHttpResponse({"code": 0, "msg": "success"})

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            resp, sent_payload, fallback_used = feishu_notify.send_with_fallback(
                tpl, tpl["webhook_url"], payload, retries=1
            )

        self.assertEqual(sent_types, ["interactive", "text"])
        self.assertTrue(fallback_used)
        self.assertEqual(sent_payload["msg_type"], "text")
        self.assertEqual(resp["code"], 0)
        self.assertTrue(
            feishu_notify.find_matched_keywords(
                feishu_notify.extract_visible_text(sent_payload),
                tpl["required_keywords"],
            )
        )

    def test_keyword_error_19024_raises_without_fallback(self) -> None:
        tpl = feishu_notify.load_template(REPO_ROOT, "issue-solver")
        payload, _ = feishu_notify.build_payload(tpl, tpl["example_data"])

        def fake_urlopen(req, timeout=15.0):
            return _FakeHttpResponse({"code": 19024, "msg": "Key Words Not Found"})

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            with self.assertRaises(feishu_notify.FeishuApiError) as ctx:
                feishu_notify.send_with_fallback(tpl, tpl["webhook_url"], payload, retries=1)

        self.assertEqual(ctx.exception.code, 19024)

    def test_cli_send_dry_run_from_data_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_path = Path(tmp) / "payload.json"
            data_path.write_text(
                json.dumps({"status": "synced", "main_sync_status": "up-to-date", "summary": "同步完成"}),
                encoding="utf-8",
            )
            stdout_buf = io.StringIO()
            argv = [
                "feishu_notify.py",
                "send",
                "--skill",
                "pr-review-responder",
                "--data-file",
                str(data_path),
                "--dry-run",
            ]
            with mock.patch.object(sys, "argv", argv):
                with mock.patch.object(sys, "stdout", stdout_buf):
                    exit_code = feishu_notify.main()

        self.assertEqual(exit_code, 0)
        res = json.loads(stdout_buf.getvalue())
        self.assertTrue(res["ok"])
        self.assertTrue(res["dry_run"])
        self.assertEqual(res["status"], "synced")
        self.assertTrue(res["hit_keywords"])


if __name__ == "__main__":
    unittest.main()
