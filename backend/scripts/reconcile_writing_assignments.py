"""Reconcile `writing_assignments.status` against canonical `writing_essays.status`.

Runs in dry-run mode by default so operators inspect the planned diff list and
any `ai_failed` assignments before passing `--apply`.

Usage:
    cd backend
    python scripts/reconcile_writing_assignments.py           # dry-run (default)
    python scripts/reconcile_writing_assignments.py --apply   # apply updates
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
        description="Reconcile writing_assignments.status against writing_essays.status.",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Write status updates to the database (default is dry-run preview only).",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Maximum number of assignment rows to update (or preview).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print the full report as JSON.",
    )
    args = parser.parse_args(argv)

    report = reconcile_writing_assignments(
        dry_run=not args.apply,
        limit=args.limit,
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, default=str))
    else:
        mode = "APPLY" if args.apply else "DRY-RUN"
        print(
            f"[{mode}] scanned={report['scanned']} "
            f"matched_changes={report['matched_changes']} "
            f"applied={report['applied']} "
            f"ai_failed={len(report['ai_failed'])} "
            f"errors={len(report['errors'])}"
        )
        for ch in report["changes"]:
            flag = "applied" if ch["applied"] else "planned"
            print(
                f"  [{flag}] assignment={ch['assignment_id']} essay={ch['essay_id']} "
                f"{ch['before_status']} -> {ch['after_status']} (essay={ch['essay_status']})"
            )
        for failed in report["ai_failed"]:
            print(
                f"  [ai_failed] assignment={failed['assignment_id']} essay={failed['essay_id']} "
                f"assignment_status={failed['assignment_status']} (essay=failed)"
            )
        for err in report["errors"]:
            print(
                f"  [error] assignment={err['assignment_id']} essay={err['essay_id']} "
                f"error={err['error']}"
            )
    return 1 if report["errors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
