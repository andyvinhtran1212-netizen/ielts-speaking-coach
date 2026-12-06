"""Dry-run audit of `writing_assignments.status` vs `writing_essays.status`.

Strictly read-only (0 database writes): prints planned drift repairs and
`ai_failed` assignment rows so operators can inspect before any atomic SQL
remediation (`K-G4-5b`).

Usage:
    cd backend
    python scripts/reconcile_writing_assignments.py           # human-readable dry-run
    python scripts/reconcile_writing_assignments.py --json    # machine-readable output
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

_BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(_BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(_BACKEND_ROOT))

import scripts._script_env as _script_env  # noqa: E402

_script_env.load_env()

from services.writing_assignment_status_sync import reconcile_writing_assignments  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only dry-run audit comparing writing_assignments.status against writing_essays.status.",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Maximum number of planned drift rows to include.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print the full dry-run report as JSON.",
    )
    args = parser.parse_args(argv)

    report = reconcile_writing_assignments(limit=args.limit)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, default=str))
    else:
        print(
            f"[DRY-RUN] scanned={report['scanned']} "
            f"matched_changes={report['matched_changes']} "
            f"applied={report['applied']} "
            f"ai_failed={len(report['ai_failed'])}"
        )
        for ch in report["changes"]:
            print(
                f"  [planned] assignment={ch['assignment_id']} essay={ch['essay_id']} "
                f"{ch['before_status']} -> {ch['after_status']} (essay={ch['essay_status']})"
            )
        for failed in report["ai_failed"]:
            print(
                f"  [ai_failed] assignment={failed['assignment_id']} essay={failed['essay_id']} "
                f"assignment_status={failed['assignment_status']} (essay=failed)"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
