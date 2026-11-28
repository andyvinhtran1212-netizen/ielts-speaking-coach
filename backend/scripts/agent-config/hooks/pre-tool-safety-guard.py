#!/usr/bin/env python3
"""PreToolUse hook for run_command: require explicit confirmation on gated high-risk actions."""

import json
import re
import sys


HIGH_RISK_RULES = (
    (
        "history-rewrite or destructive git",
        re.compile(
            r"(?:\bgit\s+reset\s+--hard\b"
            r"|\bgit\s+clean\s+-[^\n]*f"
            r"|\bgit\s+push\b[^\n]*(?:\s--force(?:-with-lease)?\b|\s-f\b))"
        ),
    ),
    (
        "direct push to main",
        re.compile(r"\bgit\s+push\b[^\n]*\b(?:HEAD:)?main\b"),
    ),
    (
        "PR merge",
        re.compile(r"\bgh\s+pr\s+merge\b"),
    ),
    (
        "production mutation target",
        re.compile(
            r"(?=.*\b(?:huwsmtubwulikhlmcirx|ielts-speaking-coach-production)\b)"
            r"(?=.*\b(?:psql|migrate|apply|deploy|POST|PUT|PATCH|DELETE|curl\s+-X\s+(?:POST|PUT|PATCH|DELETE))\b)",
            re.IGNORECASE,
        ),
    ),
)


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        print(json.dumps({"decision": "allow"}))
        return 0

    tool_call = payload.get("toolCall") or {}
    if tool_call.get("name") != "run_command":
        print(json.dumps({"decision": "allow"}))
        return 0

    args = tool_call.get("args") or {}
    cmd = args.get("CommandLine") or ""
    if not isinstance(cmd, str) or not cmd.strip():
        print(json.dumps({"decision": "allow"}))
        return 0

    for category, pattern in HIGH_RISK_RULES:
        if pattern.search(cmd):
            print(
                json.dumps(
                    {
                        "decision": "force_ask",
                        "reason": (
                            f"Thao tác rủi ro cao ({category}) cần xác nhận rõ ràng "
                            "và đối chiếu DECISIONS.md trước khi chạy."
                        ),
                    }
                )
            )
            return 0

    if args.get("BypassSandbox") is True:
        print(
            json.dumps(
                {
                    "decision": "ask",
                    "reason": "Lệnh yêu cầu chạy ngoài sandbox.",
                }
            )
        )
        return 0

    print(json.dumps({"decision": "allow"}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
