"""Migration number register (G01-T06).

Compares the ``*.sql`` file names in ``backend/migrations`` with the rows of
``backend/migrations/register.tsv``. It reads file names only, never SQL.
"""

from __future__ import annotations

import re
import warnings
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
REGISTER = MIGRATIONS / "register.tsv"

HEADER = ["number", "filename", "state", "owner", "spec", "note"]
STATES = {"present", "reserved", "abandoned"}
BLOCK_STATE = "block"
BLOCK_RANGE_RE = re.compile(r"^(\d{3})-(\d{3})$")
# Numbers below this predate the package blocks (MIGNUM-0058): never flagged.
FIRST_BLOCK_NUMBER = 381
# FR-004: warn when the highest number gets close to the 3-digit limit.
THREE_DIGIT_WARN_AT = 900
NUMBER_RE = re.compile(r"^\d{3}[a-z]?$")
ROLLBACK_NUMBER_RE = re.compile(r"^\d{3}r$")
FILE_NUMBER_RE = re.compile(r"^(\d{3}[a-z]?)_")
UNKNOWN_OWNER = "unknown-ask-owner"


def _rows() -> list[dict[str, str]]:
    lines = [
        line
        for line in REGISTER.read_text(encoding="utf-8").splitlines()
        if line and not line.startswith("#")
    ]
    assert lines[0].split("\t") == HEADER
    rows = []
    for line in lines[1:]:
        cells = line.split("\t")
        assert len(cells) == len(HEADER), f"wrong column count: {line!r}"
        rows.append(dict(zip(HEADER, cells)))
    return rows


def _number_rows() -> list[dict[str, str]]:
    """Rows for single migration numbers (everything except ``block`` rows)."""
    return [row for row in _rows() if row["state"] != BLOCK_STATE]


def _blocks() -> list[dict]:
    blocks = []
    for row in _rows():
        if row["state"] != BLOCK_STATE:
            continue
        match = BLOCK_RANGE_RE.match(row["number"])
        assert match, f"block row {row['number']!r} must look like 400-419"
        low, high = int(match.group(1)), int(match.group(2))
        assert low <= high, f"block {row['owner']} has low > high: {row['number']}"
        prefixes = [p for p in row["spec"].split(",") if p and p != "-"]
        blocks.append({"owner": row["owner"], "low": low, "high": high, "specs": prefixes})
    return blocks


def _block_of(number: int, blocks: list[dict]) -> dict | None:
    return next((b for b in blocks if b["low"] <= number <= b["high"]), None)


PACKAGE_CODE_RE = re.compile(r"^(G\d{2})(-|$)")


def _fits_block(row: dict[str, str], block: dict) -> bool:
    if block["specs"] == ["*"]:
        return True
    owner, spec = row["owner"], row["spec"]
    # An owner that names a package code decides alone: "G09-T01" is G09's even
    # when its spec is one that the block lists. The spec list is only an alias
    # for rows whose owner carries no package code (historical rows, "-").
    if PACKAGE_CODE_RE.match(owner):
        return owner == block["owner"] or owner.startswith(block["owner"] + "-")
    return any(owner.startswith(p) or spec.startswith(p) for p in block["specs"])


def _block_violations(rows: list[dict[str, str]], blocks: list[dict]) -> list[str]:
    """FR-002: a held number must sit in a block that its owner/spec fits."""
    problems = []
    ordered = sorted(blocks, key=lambda b: b["low"])
    for first, second in zip(ordered, ordered[1:]):
        if second["low"] <= first["high"]:
            problems.append(f"blocks {first['owner']} and {second['owner']} overlap")
    for row in rows:
        if row["state"] not in {"present", "reserved"}:
            continue
        number = int(row["number"][:3])
        if ROLLBACK_NUMBER_RE.match(row["number"]) or number < FIRST_BLOCK_NUMBER:
            continue
        block = _block_of(number, blocks)
        if block is None:
            problems.append(f"{row['number']} is outside every block")
        elif not _fits_block(row, block):
            problems.append(
                f"{row['number']} belongs to block {block['owner']}, "
                f"not to owner {row['owner']!r} / spec {row['spec']!r}"
            )
    return problems


def _is_rollback(filename: str) -> bool:
    return "_rollback" in filename


def _file_number(filename: str) -> str:
    match = FILE_NUMBER_RE.match(filename)
    assert match, f"{filename} does not start with a three-digit number"
    return match.group(1)


def _next_number(rows: list[dict[str, str]]) -> int:
    held = [
        int(row["number"][:3])
        for row in rows
        if row["state"] in {"present", "reserved"}
        and not ROLLBACK_NUMBER_RE.match(row["number"])
    ]
    return max(held) + 1


def test_register_rows_are_well_formed():
    numbers = set()
    for row in _rows():
        number = row["number"]
        if row["state"] == BLOCK_STATE:
            assert BLOCK_RANGE_RE.match(number), number
            assert row["filename"] == "-", f"block {number} names a file"
            assert row["owner"] not in {"", "-"}, f"block {number} has no owner"
            assert number not in numbers, f"block {number} has two register rows"
            numbers.add(number)
            continue
        assert NUMBER_RE.match(number) or ROLLBACK_NUMBER_RE.match(number), number
        assert number not in numbers, f"number {number} has two register rows"
        numbers.add(number)
        assert row["state"] in STATES, f"{number}: unknown state {row['state']!r}"
        if row["state"] == "present":
            assert row["filename"] != "-", f"{number} is present without a file name"
        else:
            assert row["filename"] == "-", f"{number} is {row['state']} but names a file"


def test_every_sql_file_has_a_present_register_row():
    by_filename = {row["filename"]: row for row in _number_rows() if row["filename"] != "-"}
    for path in sorted(MIGRATIONS.glob("*.sql")):
        row = by_filename.get(path.name)
        assert row is not None, f"{path.name} has no register row"
        assert row["state"] == "present", f"{path.name} is listed as {row['state']}"
        if _is_rollback(path.name):
            assert ROLLBACK_NUMBER_RE.match(row["number"]), path.name
        else:
            assert row["number"] == _file_number(path.name), path.name


def test_every_present_row_has_its_file():
    for row in _number_rows():
        if row["state"] == "present":
            assert (MIGRATIONS / row["filename"]).is_file(), (
                f"{row['number']}: {row['filename']} is listed as present but missing"
            )


def test_no_two_forward_files_share_a_number():
    seen: dict[str, str] = {}
    for path in sorted(MIGRATIONS.glob("*.sql")):
        if _is_rollback(path.name):
            continue
        number = _file_number(path.name)
        assert number not in seen, f"{path.name} and {seen[number]} share number {number}"
        seen[number] = path.name


def test_reserved_numbers_name_an_owner():
    unknown = []
    for row in _number_rows():
        if row["state"] != "reserved":
            continue
        assert row["owner"] not in {"", "-"}, f"reserved {row['number']} has no owner"
        if row["owner"] == UNKNOWN_OWNER:
            unknown.append(row["number"])
    if unknown:
        warnings.warn(
            "reserved numbers with an unconfirmed owner: " + ", ".join(unknown),
            stacklevel=1,
        )


def test_reports_the_next_number():
    rows = _number_rows()
    next_number = _next_number(rows)
    taken = {row["number"][:3] for row in rows}
    assert f"{next_number:03d}" not in taken
    print(f"next migration number: {next_number:03d}")


def test_blocks_cover_the_commercialisation_ranges_without_overlap():
    blocks = _blocks()
    assert {b["owner"] for b in blocks} >= {
        "G04", "G05", "G06", "G07", "G09", "G08", "G11", "G12", "G13", "RESERVE",
    }
    assert _block_violations([], blocks) == []


def test_every_held_number_from_381_sits_in_a_block_that_fits_its_owner():
    assert _block_violations(_number_rows(), _blocks()) == []


def _row(number: str, owner: str, spec: str = "-", state: str = "reserved") -> dict[str, str]:
    return {"number": number, "filename": "-", "state": state, "owner": owner, "spec": spec, "note": "-"}


def test_a_number_in_another_packages_block_is_rejected():
    # Scenario 1 (MIGNUM-0058): a G09 task holds 405, which is G06's block.
    problems = _block_violations([_row("405", "G09-T01")], _blocks())
    assert any("405 belongs to block G06" in problem for problem in problems), problems


def test_the_owner_package_or_a_listed_spec_may_use_its_block():
    blocks = _blocks()
    assert _block_violations([_row("405", "G06-T09")], blocks) == []
    assert _block_violations([_row("405", "-", "LIBRARY-0061")], blocks) == []
    assert _block_violations([_row("500", "G04-T18", "ACCOUNTDATA-0100")], blocks) == []


def test_a_number_outside_every_block_is_rejected_but_history_is_exempt():
    gap_blocks = [{"owner": "G06", "low": 400, "high": 419, "specs": []}]
    problems = _block_violations([_row("450", "G06-T01")], gap_blocks)
    assert any("450 is outside every block" in p for p in problems), problems
    blocks = _blocks()
    assert _block_violations([_row("371", "FREETRIAL-0047 T001", state="present")], blocks) == []
    assert _block_violations([_row("032r", "-", state="present")], blocks) == []


def test_the_reserve_band_runs_to_999_so_a_number_from_900_warns_not_fails():
    blocks = _blocks()
    assert _block_of(999, blocks)["owner"] == "RESERVE"
    for number in ("899", "900", "905", "999"):
        assert _block_violations([_row(number, "G04-T99")], blocks) == [], number


def test_an_owner_naming_another_package_is_not_rescued_by_a_listed_spec():
    blocks = _blocks()
    problems = _block_violations([_row("405", "G09-T01", "LIBRARY-0061")], blocks)
    assert any("405 belongs to block G06" in p for p in problems), problems
    # The same spec passes when the owner carries no package code.
    assert _block_violations([_row("405", "-", "LIBRARY-0061")], blocks) == []
    assert _block_violations([_row("381", "FU-2281", "BLACKEYE-0052")], blocks) == []


def test_package_codes_end_at_a_dash_and_spec_prefixes_are_full_ids():
    blocks = _blocks()
    assert any("belongs to block G06" in p for p in _block_violations([_row("405", "G060-T01")], blocks))
    assert any("belongs to block G08" in p for p in _block_violations([_row("461", "-", "EXAMPLE-0001")], blocks))
    assert _block_violations([_row("461", "-", "EXAMREAD-0067")], blocks) == []


def test_overlapping_blocks_are_rejected_naming_both_packages():
    blocks = [
        {"owner": "G06", "low": 400, "high": 419, "specs": []},
        {"owner": "G07", "low": 419, "high": 439, "specs": []},
    ]
    problems = _block_violations([], blocks)
    assert any("G06" in p and "G07" in p and "overlap" in p for p in problems), problems


def test_warns_when_the_highest_number_nears_three_digits():
    highest = _next_number(_number_rows()) - 1
    if highest >= THREE_DIGIT_WARN_AT:
        warnings.warn(
            f"highest migration number is {highest}; plan the move past 3 digits "
            "(a separate spec) before 999",
            stacklevel=1,
        )
    assert highest <= 999, "migration numbers no longer fit three digits"
