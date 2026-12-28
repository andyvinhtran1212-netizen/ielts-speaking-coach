"""seed_exams.py — import a folder of exam *.md files into the exam tables.

Idempotent: exam_service.import_exam upserts exam_tests by `code` and replaces the
test's exam_questions, so a re-run is safe. Run AFTER migration 134 is applied:

    cd backend && python -m scripts.seed_exams --source-dir <private repo>/backend/content/exams

The papers carry answer keys, so they live in the private content repo
(docs/PRIVATE_CONTENT.md).

Each file is parsed + validated first; a file with validation errors is logged
and skipped (the loop continues), matching migrate_vocab_to_cards.
"""
from __future__ import annotations

import argparse
import logging
from pathlib import Path

from services.exam_service import import_exam

logging.basicConfig(level=logging.INFO, format="%(message)s")
logger = logging.getLogger("seed_exams")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Import a folder of exam files into the exam tables.")
    parser.add_argument("--source-dir", type=Path, required=True)
    source_dir = parser.parse_args(argv).source_dir
    files = sorted(source_dir.glob("*.md"))
    if not files:
        raise SystemExit(f"No exam files in {source_dir}")
    logger.info("Found %d exam file(s) under %s", len(files), source_dir)

    ok = errors = 0
    for md in files:
        res = import_exam(md.read_text(encoding="utf-8"), dry_run=False)
        if not res.get("ok"):
            errors += 1
            msgs = "; ".join(e.get("message", "") for e in res.get("validation_errors") or [])
            logger.warning("  ✗ %s — %s", md.name, msgs)
            continue
        ok += 1
        logger.info("  ✓ %s — test_id=%s, %d question(s)", md.name,
                    res.get("test_id"), res.get("questions"))

    logger.info("Done. imported=%d errors=%d", ok, errors)


if __name__ == "__main__":
    main()
