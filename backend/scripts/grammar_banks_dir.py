"""Where the authored grammar quiz banks are.

They carry answer keys and live in the private content repo
(docs/PRIVATE_CONTENT.md). Set ``AVER_CONTENT_DIR`` to a checkout of it.
"""
import os
from pathlib import Path

BANKS_DIR = Path(os.environ.get("AVER_CONTENT_DIR") or Path(__file__).resolve().parents[2]) / "docs" / "grammar-quiz-banks"
