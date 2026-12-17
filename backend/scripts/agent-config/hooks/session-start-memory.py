#!/usr/bin/env python3
"""SessionStart hook: inject a concise reminder of active shared memory files."""

import json
import sys
from pathlib import Path


MEMORY_FILES = (
    "HANDOFF.md",
    "DECISIONS.md",
    "TASKS.md",
    "CONTEXT.md",
    "AGENTS.md",
    "GEMINI.md",
    "AVER-TIEN-DO/README.md",
)


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        payload = {}

    roots = []
    cwd = payload.get("cwd")
    if isinstance(cwd, str) and cwd:
        roots.append(Path(cwd))
    for ws in payload.get("workspacePaths") or []:
        if isinstance(ws, str) and ws:
            p = Path(ws)
            if p not in roots:
                roots.append(p)

    found = []
    for root in roots:
        for rel in MEMORY_FILES:
            candidate = root / rel
            if candidate.exists():
                label = rel if root == roots[0] else str(candidate)
                if label not in found:
                    found.append(label)

    if found:
        files_str = ", ".join(found)
        msg = (
            f"Shared Memory active ({files_str}). "
            "Read HANDOFF.md, DECISIONS.md, TASKS.md, and check live git/PR status "
            "before making edits or changing PR/release state."
        )
    else:
        msg = (
            "Check HANDOFF.md, DECISIONS.md, TASKS.md, AGENTS.md, and live git/PR status "
            "before starting takeover work."
        )

    print(json.dumps({"injectSteps": [{"systemMessage": {"systemMessage": msg}}]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
