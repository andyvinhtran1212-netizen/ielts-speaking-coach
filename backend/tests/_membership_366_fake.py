"""Migration-366 membership & trigger layer over StrictFakeDB (Mục 1285 PR 2).

Models exact Postgres semantics from:
  - backend/migrations/366_student_archive_definer_search_path.sql
    (fn_add_student_cohort_membership, fn_add_students_cohort_membership,
     fn_sync_legacy_student_cohort_membership)
  - backend/migrations/227_student_cohort_memberships.sql
    (fn_remove_student_cohort_membership, fn_list_writing_regrade_requests)
"""

from __future__ import annotations

import copy
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any, Callable, Optional

from tests._fake_db_909 import StrictFakeDB, _StrictQuery, load_migration_schema


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat()


def _parse_dt(raw: Any) -> datetime:
    if isinstance(raw, datetime):
        return raw.astimezone(timezone.utc) if raw.tzinfo else raw.replace(tzinfo=timezone.utc)
    text = str(raw).strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


class _Mig366Query(_StrictQuery):
    """_StrictQuery with Migration 366 trigger, UUID defaults, and JSON-path .or_()."""

    def or_(self, expr: str) -> "_StrictQuery":
        # Support PostgREST JSON path filters such as `metadata->blackeye.not.is.null`
        # used by services/listening_blackeye.py without weakening StrictFakeDB column checks.
        if "->" in expr and ".not.is." in expr:
            parsed = []
            for raw in expr.split(","):
                clause = raw.strip()
                if "->" in clause and ".not.is." in clause:
                    left, rest = clause.split(".not.is.", 1)
                    col, json_key = left.split("->", 1)
                    self._check_col(col)
                    parsed.append((True, "is", f"{col}->{json_key}", None if rest.lower() == "null" else rest))
                else:
                    col, op, val = clause.split(".", 2)
                    self._check_col(col)
                    parsed.append((False, op.lower(), col, val.strip('"')))
            self._or_groups.append(parsed)
            return self
        return super().or_(expr)

    def _matches(self, row: dict[str, Any]) -> bool:
        for negated, op, col, val in self._filters:
            if not _eval_with_json(row, op, col, val, negated=negated):
                return False
        for group in self._or_groups:
            if not any(_eval_with_json(row, op, col, val, negated=negated) for negated, op, col, val in group):
                return False
        return True

    def execute(self):
        if self._op == "insert":
            if isinstance(self._payload, list):
                for item in self._payload:
                    if isinstance(item, dict) and not item.get("id"):
                        item["id"] = str(uuid.uuid4())
            elif isinstance(self._payload, dict) and not self._payload.get("id"):
                self._payload["id"] = str(uuid.uuid4())
        res = super().execute()
        if self._table == "students" and self._op in ("insert", "update", "upsert"):
            for row in (res.data or []):
                if isinstance(row, dict) and row.get("id") and row.get("cohort_id"):
                    self._db._trigger_sync_legacy_cohort(row)
        return res


def _eval_with_json(row: dict[str, Any], op: str, col: str, val: Any, *, negated: bool = False) -> bool:
    if "->" in col:
        base_col, json_key = col.split("->", 1)
        container = row.get(base_col)
        extracted = container.get(json_key) if isinstance(container, dict) else None
        if op == "is" and val is None:
            res = extracted is None
            return (not res) if negated else res
    from tests._fake_db_909 import _eval_predicate
    return _eval_predicate(row, op, col, val, negated=negated)


class Membership366FakeDB(StrictFakeDB):
    def __init__(
        self,
        tables: dict[str, list[dict[str, Any]]],
        *,
        now_fn: Optional[Callable[[], datetime]] = None,
        schema: Optional[dict[str, set[str]]] = None,
        bug_remove_skips_pointer: bool = False,
        bug_add_resets_joined_at: bool = False,
        extra_rpcs: Optional[dict[str, Callable[..., Any]]] = None,
    ):
        self.now_fn = now_fn or (lambda: datetime(2026, 12, 28, 10, 0, 0, tzinfo=timezone.utc))
        self.bug_remove_skips_pointer = bug_remove_skips_pointer
        self.bug_add_resets_joined_at = bug_add_resets_joined_at
        rpcs: dict[str, Callable[..., Any]] = {
            "fn_add_student_cohort_membership": self._rpc_add_one,
            "fn_add_students_cohort_membership": self._rpc_add_many,
            "fn_remove_student_cohort_membership": self._rpc_remove_one,
            "fn_backfill_assignment_items": self._rpc_backfill_items,
            "fn_list_writing_regrade_requests": self._rpc_list_regrade_requests,
        }
        if extra_rpcs:
            rpcs.update(extra_rpcs)
        base_schema = copy.deepcopy(load_migration_schema() if schema is None else schema)
        # Ensure columns referenced by real routes/services in legacy bootstrap tables.
        base_schema.setdefault("sessions", set()).update({
            "id", "user_id", "student_id", "status", "overall_band", "mode", "part", "topic",
            "completed_at", "created_at", "updated_at", "class_assignment_item_id",
        })
        base_schema.setdefault("student_cohort_memberships", set()).update({
            "id", "student_id", "cohort_id", "is_active", "joined_at", "left_at", "added_by", "updated_at",
        })
        super().__init__(tables, schema=base_schema, rpcs=rpcs)

    def table(self, name: str) -> _StrictQuery:
        return _Mig366Query(self, name)

    def from_(self, name: str) -> _StrictQuery:
        return _Mig366Query(self, name)

    def rpc(self, name: str, params: Optional[dict[str, Any]] = None):
        fn = self._rpcs.get(name)
        if fn is None:
            raise AssertionError(f"Unsupported RPC {name!r} (params={params!r})")
        p = params or {}
        return SimpleNamespace(execute=lambda: fn(self, p))

    def clone(self) -> "Membership366FakeDB":
        return Membership366FakeDB(
            self.tables,
            now_fn=self.now_fn,
            schema=self._schema,
            bug_remove_skips_pointer=self.bug_remove_skips_pointer,
            bug_add_resets_joined_at=self.bug_add_resets_joined_at,
        )

    def _now_iso(self) -> str:
        return _iso(self.now_fn())

    def _student_row(self, student_id: str) -> Optional[dict[str, Any]]:
        return next((s for s in self.tables.get("students", []) if str(s.get("id")) == str(student_id)), None)

    def _cohort_row(self, cohort_id: str) -> Optional[dict[str, Any]]:
        return next((c for c in self.tables.get("cohorts", []) if str(c.get("id")) == str(cohort_id)), None)

    def _trigger_sync_legacy_cohort(self, student_row: dict[str, Any]) -> None:
        """Exact mirror of public.fn_sync_legacy_student_cohort_membership (mig 366)."""
        cohort_id = student_row.get("cohort_id")
        if not cohort_id:
            return
        if student_row.get("archived_at") is not None:
            raise RuntimeError("student_archived")
        now_iso = self._now_iso()
        memberships = self.tables.setdefault("student_cohort_memberships", [])
        existing = next(
            (m for m in memberships
             if str(m.get("student_id")) == str(student_row["id"])
             and str(m.get("cohort_id")) == str(cohort_id)),
            None,
        )
        if existing is not None:
            existing["is_active"] = True
            existing["left_at"] = None
            existing["updated_at"] = now_iso
            if self.bug_add_resets_joined_at:
                existing["joined_at"] = now_iso
        else:
            memberships.append({
                "id": str(uuid.uuid4()),
                "student_id": str(student_row["id"]),
                "cohort_id": str(cohort_id),
                "is_active": True,
                "joined_at": now_iso,
                "left_at": None,
                "added_by": None,
                "updated_at": now_iso,
            })

    def _upsert_membership(self, student_id: str, cohort_id: str, added_by: Optional[str]) -> bool:
        now_iso = self._now_iso()
        memberships = self.tables.setdefault("student_cohort_memberships", [])
        existing = next(
            (m for m in memberships
             if str(m.get("student_id")) == str(student_id)
             and str(m.get("cohort_id")) == str(cohort_id)),
            None,
        )
        if existing is not None:
            was_active = bool(existing.get("is_active"))
            existing["is_active"] = True
            existing["left_at"] = None
            existing["added_by"] = added_by if added_by is not None else existing.get("added_by")
            existing["updated_at"] = now_iso
            if self.bug_add_resets_joined_at:
                # Fault injection #2: overwrite joined_at on rejoin.
                existing["joined_at"] = now_iso
            return not was_active
        memberships.append({
            "id": str(uuid.uuid4()),
            "student_id": str(student_id),
            "cohort_id": str(cohort_id),
            "is_active": True,
            "joined_at": now_iso,
            "left_at": None,
            "added_by": added_by,
            "updated_at": now_iso,
        })
        return True

    def _rpc_add_one(self, _db: StrictFakeDB, params: dict[str, Any]):
        """Exact mirror of public.fn_add_student_cohort_membership (mig 366)."""
        sid = str(params["p_student_id"])
        cid = str(params["p_cohort_id"])
        added_by = params.get("p_added_by")
        student = self._student_row(sid)
        if student is None:
            raise RuntimeError("student_not_found")
        if student.get("archived_at") is not None:
            raise RuntimeError("student_archived")
        if self._cohort_row(cid) is None:
            raise RuntimeError("cohort_not_found")
        self._upsert_membership(sid, cid, added_by)
        # COALESCE(cohort_id, p_cohort_id): keep existing primary pointer A when adding B.
        if student.get("cohort_id") is None:
            student["cohort_id"] = cid
        return SimpleNamespace(data=True)

    def _rpc_add_many(self, _db: StrictFakeDB, params: dict[str, Any]):
        """Exact mirror of public.fn_add_students_cohort_membership (mig 366)."""
        sids = list(dict.fromkeys(str(x) for x in (params.get("p_student_ids") or [])))
        cid = str(params["p_cohort_id"])
        added_by = params.get("p_added_by")
        if self._cohort_row(cid) is None:
            raise RuntimeError("cohort_not_found")
        archived = [
            sid for sid in sids
            if (st := self._student_row(sid)) is not None and st.get("archived_at") is not None
        ]
        if archived:
            raise RuntimeError("student_archived")
        added = 0
        for sid in sids:
            student = self._student_row(sid)
            if student is None:
                continue
            if self._upsert_membership(sid, cid, added_by):
                added += 1
            if student.get("cohort_id") is None:
                student["cohort_id"] = cid
        return SimpleNamespace(data=added)

    def _rpc_remove_one(self, _db: StrictFakeDB, params: dict[str, Any]):
        """Exact mirror of public.fn_remove_student_cohort_membership (mig 227/366)."""
        sid = str(params["p_student_id"])
        cid = str(params["p_cohort_id"])
        now_iso = self._now_iso()
        memberships = self.tables.setdefault("student_cohort_memberships", [])
        target = next(
            (m for m in memberships
             if str(m.get("student_id")) == sid
             and str(m.get("cohort_id")) == cid
             and m.get("is_active") is True),
            None,
        )
        if target is None:
            return SimpleNamespace(data=False)
        target["is_active"] = False
        target["left_at"] = now_iso
        target["updated_at"] = now_iso
        if not self.bug_remove_skips_pointer:
            remaining = [
                m for m in memberships
                if str(m.get("student_id")) == sid and m.get("is_active") is True
            ]
            remaining.sort(key=lambda m: (_parse_dt(m["joined_at"]), str(m["cohort_id"])))
            v_primary = str(remaining[0]["cohort_id"]) if remaining else None
            student = self._student_row(sid)
            if student is not None and str(student.get("cohort_id") or "") == cid:
                student["cohort_id"] = v_primary
        return SimpleNamespace(data=True)

    def _rpc_backfill_items(self, _db: StrictFakeDB, params: dict[str, Any]):
        """Idempotent mirror of fn_backfill_assignment_items."""
        aid = str(params["p_assignment_id"])
        sids = [str(x) for x in (params.get("p_student_ids") or [])]
        items = self.tables.setdefault("class_assignment_items", [])
        created = 0
        for sid in sids:
            if any(str(i.get("assignment_id")) == aid and str(i.get("student_id")) == sid for i in items):
                continue
            items.append({
                "id": f"item-{aid}-{sid}",
                "assignment_id": aid,
                "student_id": sid,
                "state": "pending",
                "submitted_at": None,
                "passed_at": None,
                "score": None,
                "max_score": None,
                "artifact_kind": None,
                "artifact_id": None,
                "created_at": self._now_iso(),
                "updated_at": self._now_iso(),
            })
            created += 1
        return SimpleNamespace(data=created)

    def _rpc_list_regrade_requests(self, _db: StrictFakeDB, params: dict[str, Any]):
        """Exact mirror of fn_list_writing_regrade_requests (mig 227)."""
        p_status = params.get("p_status")
        p_cohort_id = params.get("p_cohort_id")
        reqs = self.tables.get("essay_regrade_requests", [])
        memberships = self.tables.get("student_cohort_memberships", [])
        out = []
        for r in reqs:
            if p_status and r.get("status") != p_status:
                continue
            if p_cohort_id:
                active = any(
                    str(m.get("student_id")) == str(r.get("student_id"))
                    and str(m.get("cohort_id")) == str(p_cohort_id)
                    and m.get("is_active") is True
                    for m in memberships
                )
                if not active:
                    continue
            out.append(copy.deepcopy(r))
        out.sort(key=lambda r: (str(r.get("created_at") or ""), str(r.get("id") or "")), reverse=True)
        return SimpleNamespace(data=[{"requests": out, "capped": False}])
