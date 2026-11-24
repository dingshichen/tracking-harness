#!/usr/bin/env python3
"""
Antigravity PreToolUse 安全护栏钩子的单元测试套件。

@author ding.shichen
"""

from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

AUTOPILOT_DIR = Path(__file__).resolve().parents[1]
HOOK_PATH = AUTOPILOT_DIR / "guard-hook.py"

spec = importlib.util.spec_from_file_location("guard_hook", HOOK_PATH)
assert spec and spec.loader
guard_hook = importlib.util.module_from_spec(spec)
sys.modules["guard_hook"] = guard_hook
spec.loader.exec_module(guard_hook)


class GuardHookTests(unittest.TestCase):
    def test_denies_reading_secret_env_files(self) -> None:
        res = guard_hook.evaluate(
            {"toolCall": {"name": "read_file", "args": {"Path": "d:/Project/private/tracking_harness/.env.autopilot.local"}}}
        )
        self.assertEqual(res["decision"], "deny")

    def test_denies_printing_control_center_secrets(self) -> None:
        for var_name in (
            "CONTROL_PLANE_JWT_SECRET",
            "CONTROL_PLANE_ENCRYPTION_KEY",
            "POSTGRES_URL",
            "HARNESS_INTERNAL_TOKEN",
            "GITHUB_TOKEN",
        ):
            res = guard_hook.evaluate(
                {"toolCall": {"name": "run_command", "args": {"CommandLine": f"echo $env:{var_name}"}}}
            )
            self.assertEqual(res["decision"], "deny", f"未拦截打印 {var_name}")

    def test_denies_deleting_persistent_data_and_drop_database(self) -> None:
        for cmd in (
            "Remove-Item -Recurse -Force ./sandbox-volumes",
            "rm -rf ./control-center-pg",
            "del .tracking-harness\\harness.db",
            'psql -c "DROP DATABASE tracking_harness_cc;"',
            "DROP SCHEMA public CASCADE;",
            "git push origin main",
        ):
            res = guard_hook.evaluate({"toolCall": {"name": "run_command", "args": {"CommandLine": cmd}}})
            self.assertEqual(res["decision"], "deny", f"未拦截高危命令: {cmd}")

    def test_allows_safe_commands_and_files(self) -> None:
        for cmd in (
            "pnpm verify:qa",
            "git status",
            "python scripts/autopilot/github_cli.py issue-list --state open",
            "pnpm test apps/control-plane apps/admin",
        ):
            res = guard_hook.evaluate({"toolCall": {"name": "run_command", "args": {"CommandLine": cmd}}})
            self.assertEqual(res["decision"], "allow", f"误拦截安全命令: {cmd}")

        file_res = guard_hook.evaluate(
            {"toolCall": {"name": "read_file", "args": {"Path": "d:/Project/private/tracking_harness/.env.example"}}}
        )
        self.assertEqual(file_res["decision"], "allow")


if __name__ == "__main__":
    unittest.main()
