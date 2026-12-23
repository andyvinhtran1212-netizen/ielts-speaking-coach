"""Root of the content that lives in the private repo (docs/PRIVATE_CONTENT.md).

Set ``AVER_CONTENT_DIR`` to a checkout of it. Without it, paths resolve inside
this repo, where those files no longer exist and the scripts stop on a missing
file.
"""
from __future__ import annotations

import os
from pathlib import Path

CONTENT_ROOT = Path(os.environ.get("AVER_CONTENT_DIR") or Path(__file__).resolve().parents[2])
