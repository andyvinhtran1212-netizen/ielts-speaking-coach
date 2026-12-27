"""Where the authored grammar quiz banks are.

They carry answer keys and live in the private content repo
(docs/PRIVATE_CONTENT.md). Set ``AVER_CONTENT_DIR`` to a checkout of it.
"""
import os
from pathlib import Path

BANKS_DIR = Path(os.environ.get("AVER_CONTENT_DIR") or Path(__file__).resolve().parents[2]) / "docs" / "grammar-quiz-banks"


def list_banks(directory: Path = BANKS_DIR) -> list[Path]:
    """Return the ``G-*.md`` files, or stop: no banks must never look like success."""
    files = sorted(Path(directory).glob("G-*.md"))
    if not files:
        raise SystemExit(
            f"No grammar quiz banks in {directory}. "
            "Set AVER_CONTENT_DIR to a checkout of the private content repo (docs/PRIVATE_CONTENT.md)."
        )
    return files
