#!/usr/bin/env python3
"""
Antigravity PreToolUse 安全护栏钩子。
拦截高危破坏性命令与密钥泄露读取，保障无人值守自循环始终在安全边界内运行。

@author ding.shichen
"""

from __future__ import annotations

import json
import re
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

SECRET_FILE_PATTERN = re.compile(r"(^|[\\/])\.env(\.autopilot\.local|\.local)?$", re.IGNORECASE)

DANGEROUS_CMD_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (
        re.compile(r"\bgit\s+push\b[^\n]*\b(main|master)\b", re.IGNORECASE),
        "安全护栏拦截：禁止向 main/master 分支直接 git push，请推送到隔离分支 auto/issue-* 并创建 PR。",
    ),
    (
        re.compile(r"\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b|\s--force-with-lease\b)", re.IGNORECASE),
        "安全护栏拦截：无人值守模式禁止使用 --force / -f 强制推送。",
    ),
    (
        re.compile(r"\bgit\s+reset\s+--hard\b", re.IGNORECASE),
        "安全护栏拦截：禁止在工作区执行 git reset --hard，以免误删人工或未提交改动。",
    ),
    (
        re.compile(r"\bgit\s+clean\b[^\n]*-[a-z]*f[a-z]*d[a-z]*x|\bgit\s+clean\b[^\n]*-fdx", re.IGNORECASE),
        "安全护栏拦截：禁止执行 git clean -fdx 清理忽略文件（会误删 .env.autopilot.local 与本地数据库）。",
    ),
    (
        re.compile(r"\.env\.autopilot\.local", re.IGNORECASE),
        "安全护栏拦截：禁止在终端命令中直接访问或输出 .env.autopilot.local，请通过 scripts/autopilot/github_cli.py 静默调用。",
    ),
    (
        re.compile(
            r"(echo|Write-Output|Write-Host|printenv|Get-ChildItem\s+Env:).*(TRACKING_HARNESS_GITHUB_TOKEN|GITHUB_TOKEN|GH_TOKEN|TRACKING_HARNESS_GITLAB_TOKEN|CONTROL_PLANE_JWT_SECRET|CONTROL_PLANE_ENCRYPTION_KEY|POSTGRES_URL|HARNESS_INTERNAL_TOKEN)",
            re.IGNORECASE,
        ),
        "安全护栏拦截：禁止打印 GitHub/GitLab Token 或中控机密环境变量。",
    ),
    (
        re.compile(
            r"(Remove-Item|rm|del)\b[^\n]*(harness\.db|sandbox-volumes|control-center-pg|\.tracking-harness[\\/]control-center)",
            re.IGNORECASE,
        ),
        "安全护栏拦截：禁止删除主仓库 .tracking-harness/harness.db、sandbox-volumes 或中控持久化数据目录。",
    ),
    (
        re.compile(r"\bDROP\s+(DATABASE|SCHEMA)\b", re.IGNORECASE),
        "安全护栏拦截：禁止执行 DROP DATABASE / DROP SCHEMA 毁库级 SQL。",
    ),
]


def evaluate(payload: dict) -> dict:
    tool_call = payload.get("toolCall") or {}
    tool_name = str(tool_call.get("name") or "").lower()
    args = tool_call.get("args") or {}

    if tool_name in ("read_file", "view_file", "write_file", "edit_file"):
        path_val = str(args.get("Path") or args.get("path") or "")
        if path_val and SECRET_FILE_PATTERN.search(path_val.strip()):
            return {
                "decision": "deny",
                "reason": "安全护栏拦截：禁止直接读写 .env / .env.autopilot.local 密钥文件。",
            }
        return {"decision": "allow"}

    if tool_name == "run_command":
        cmd = str(args.get("CommandLine") or args.get("command") or "")
        for pattern, reason in DANGEROUS_CMD_PATTERNS:
            if pattern.search(cmd):
                return {"decision": "deny", "reason": reason}
        return {"decision": "allow"}

    return {"decision": "allow"}


def main() -> int:
    raw = sys.stdin.read().strip()
    if not raw:
        print(json.dumps({"decision": "allow"}))
        return 0
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        print(json.dumps({"decision": "allow"}))
        return 0
    result = evaluate(payload)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
