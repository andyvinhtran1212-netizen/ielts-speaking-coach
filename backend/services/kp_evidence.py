"""kp_evidence — record learning signals and roll them into KP mastery (Phase 1).

Rule-based, NO AI at runtime (the quality bar: mastery must be canonical and
explainable). Every skill funnels its signals here through one of the record_*
helpers, so a learner's grammar/vocab profile is unified across Speaking, SRS,
exams and quizzes instead of living in parallel tables.

Model weights (plan §2.3 — microcheck > exam_item > implicit) and the time-decay
are centralized below as tunable constants. `compute_mastery` is a PURE function
(unit-tested without a DB); the record/recompute paths are best-effort against
the DB and NEVER raise into a caller's critical path (mirrors
grading._save_grammar_recommendations — non-fatal, non-blocking).
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Optional

from database import supabase_admin
from services import kp_registry
from services.content_import_service import slugify
from services.supabase_paging import fetch_all

logger = logging.getLogger(__name__)

# ── Tunable model (plan §2.3) ────────────────────────────────────────────────
# Weight by evidence source. Ordering is the contract; the exact numbers are
# tunable. microcheck (explicit recall) > direct answer (exam/quiz/srs) > implicit.
WEIGHTS: dict[str, float] = {
    "microcheck":        3.0,
    "exam_right":        2.0,
    "exam_wrong":        2.0,
    "quiz":              2.0,
    "srs_review":        2.0,
    "distractor_chosen": 1.0,
    "speaking_feedback": 1.0,
    "writing_feedback":  1.0,
}

VALID_SOURCES = frozenset(WEIGHTS)

# Direct practice sources whose ±1 signals adjust grammar_weak_areas (speaking_feedback
# is excluded because Speaking recommendations are already counted directly from
# grammar_recommendations and Speaking positive signals remain deferred).
GRAMMAR_CLEARANCE_SOURCES = frozenset({"quiz", "microcheck", "exam_right", "exam_wrong"})

# Recent evidence counts more: an evidence's weight halves every HALF_LIFE_DAYS.
# Same time-based spirit as services/retention.py (there: hard expiry windows;
# here: a continuous decay factor), so mastery fades if a KP is left unpracticed.
HALF_LIFE_DAYS = 30.0

# score buckets → status. Symmetric: two fresh direct-answer signals (2×±1×~1.0)
# push to strong/weak; anything mixed/thin stays 'learning'.
STRONG_THRESHOLD = 2.0

# rating → signal for SRS reviews.
_SRS_SIGNAL = {"good": 1, "easy": 1, "hard": -1, "again": -1}


def _parse_ts(value) -> Optional[datetime]:
    if not value:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except (ValueError, TypeError):
        return None


def _decay(age_days: float) -> float:
    """Evidence weight multiplier for something `age_days` old (1.0 fresh → 0.5 at
    one half-life). Never negative; future-dated rows (clock skew) clamp to 1.0."""
    if age_days <= 0:
        return 1.0
    return 0.5 ** (age_days / HALF_LIFE_DAYS)


def _status_for_score(score: float) -> str:
    if score >= STRONG_THRESHOLD:
        return "strong"
    if score <= -STRONG_THRESHOLD:
        return "weak"
    return "learning"


def decay_snapshot_mastery(
    score,
    stored_status,
    reference_ts,
    now: Optional[datetime] = None,
) -> tuple:
    """Re-apply exponential time decay from a stored `user_kp_mastery` snapshot
    (`updated_at` or fallback `last_evidence_at`) to `now`.

    Because `score(t0) = Σ signal · weight · 0.5^((t0 - ti)/H)`, decaying by
    `0.5^((t - t0)/H)` at read time produces the exact same score and status as
    recomputing from raw `kp_evidence` rows, ensuring stale weaknesses fade out
    even without new writes."""
    if score is None:
        return score, stored_status
    try:
        numeric_score = float(score)
    except (TypeError, ValueError):
        return score, stored_status
    ref_dt = _parse_ts(reference_ts)
    if ref_dt is None:
        rounded = round(numeric_score, 4)
        return rounded, stored_status or _status_for_score(rounded)
    read_now = _parse_ts(now) or datetime.now(timezone.utc)
    age_days = max(0.0, (read_now - ref_dt).total_seconds() / 86400.0)
    decayed = round(numeric_score * _decay(age_days), 4)
    return decayed, _status_for_score(decayed)


# ── pure aggregate ───────────────────────────────────────────────────────────

def compute_mastery(evidence_rows: list[dict], now: Optional[datetime] = None) -> dict:
    """Roll evidence rows ({signal, weight, created_at}) into a mastery snapshot.

    score = Σ signal · weight · decay(age). status buckets the score. Pure and
    deterministic given `now` — the record path passes an explicit now so the
    stored snapshot is reproducible."""
    now = now or datetime.now(timezone.utc)
    score = 0.0
    last_at: Optional[datetime] = None
    for r in evidence_rows:
        ts = _parse_ts(r.get("created_at"))
        if ts is None:
            age_days = 0.0
        else:
            age_days = max(0.0, (now - ts).total_seconds() / 86400.0)
            if last_at is None or ts > last_at:
                last_at = ts
        try:
            signal = float(r.get("signal") or 0)
            weight = float(r.get("weight") if r.get("weight") is not None else 1.0)
        except (TypeError, ValueError):
            continue
        score += signal * weight * _decay(age_days)

    return {
        "score": round(score, 4),
        "status": _status_for_score(score),
        "evidence_count": len(evidence_rows),
        "last_evidence_at": last_at.isoformat() if last_at else None,
    }


# ── KP id resolution (cache the small, stable knowledge_points table) ─────────

_kp_index: Optional[dict[tuple, str]] = None


def _load_kp_index(db=None) -> dict[tuple, str]:
    global _kp_index
    if db is None and _kp_index is not None:
        return _kp_index
    client = db if db is not None else supabase_admin
    idx: dict[tuple, str] = {}
    start = 0
    while True:
        rows = (client.table("knowledge_points")
                .select("id,kp_type,ref_slug,anchor")
                .order("id")
                .range(start, start + 999).execute().data or [])
        for r in rows:
            idx[(r["kp_type"], r["ref_slug"], r.get("anchor") or "")] = r["id"]
        if len(rows) < 1000:
            break
        start += 1000
    if db is None:
        _kp_index = idx
    return idx


def reset_kp_index_cache() -> None:
    """Drop the cached KP index (call after seeding new KPs in a live process)."""
    global _kp_index
    _kp_index = None


def resolve_kp_id(kp_type: str, ref_slug: str, anchor: str = "") -> Optional[str]:
    return _load_kp_index().get((kp_type, ref_slug, anchor or ""))


# ── record + recompute (best-effort DB) ──────────────────────────────────────

def recompute_mastery(user_id: str, kp_id: str, now: Optional[datetime] = None) -> Optional[dict]:
    """Re-derive user_kp_mastery for one (user, kp) from ALL its evidence and
    upsert the snapshot. Returns the snapshot, or None on DB error."""
    now = now or datetime.now(timezone.utc)
    try:
        rows = (supabase_admin.table("kp_evidence")
                .select("signal,weight,created_at")
                .eq("user_id", user_id).eq("kp_id", kp_id)
                .execute().data or [])
        agg = compute_mastery(rows, now)
        # Atomic, non-regressing upsert (fn_upsert_kp_mastery, mig 132): a stale
        # compute over fewer rows can't clobber a fresher aggregate under
        # concurrent evidence writes for the same (user, kp).
        supabase_admin.rpc("fn_upsert_kp_mastery", {
            "p_user":   user_id,
            "p_kp":     kp_id,
            "p_score":  agg["score"],
            "p_status": agg["status"],
            "p_count":  agg["evidence_count"],
            "p_last":   agg["last_evidence_at"],
            "p_now":    now.isoformat(),
        }).execute()
        return agg
    except Exception as e:  # noqa: BLE001 — best-effort, never fatal
        logger.warning("[kp] recompute_mastery failed user=%s kp=%s: %s", user_id, kp_id, e)
        return None


def record_evidence(user_id: str, *, kp_type: str, ref_slug: str, anchor: str = "",
                    source: str, signal: int, context: Optional[dict] = None) -> Optional[str]:
    """Insert one kp_evidence row (weight derived from source) + recompute mastery.
    Returns the kp_id written, or None if the KP doesn't resolve / source invalid.
    Raises on DB failure — callers on a critical path use record_evidence_safe."""
    if source not in VALID_SOURCES:
        logger.warning("[kp] unknown evidence source '%s' — skipped", source)
        return None
    if signal not in (-1, 1):
        logger.warning("[kp] invalid signal %r (must be ±1) — skipped", signal)
        return None
    kp_id = resolve_kp_id(kp_type, ref_slug, anchor)
    if not kp_id:
        logger.info("[kp] no KP for (%s, %s, %s) — evidence skipped", kp_type, ref_slug, anchor)
        return None
    supabase_admin.table("kp_evidence").insert({
        "user_id": user_id, "kp_id": kp_id, "source": source,
        "signal":  signal,  "weight": WEIGHTS[source], "context": context or {},
    }).execute()
    recompute_mastery(user_id, kp_id)
    return kp_id


def record_evidence_safe(user_id: str, **kwargs) -> Optional[str]:
    """Never-raising wrapper for wiring into critical paths (grading, review
    submit). A failure here must never break the user-facing flow."""
    try:
        return record_evidence(user_id, **kwargs)
    except Exception as e:  # noqa: BLE001
        logger.warning("[kp] record_evidence failed (non-fatal): %s", e)
        return None


# ── skill-signal wiring helpers ──────────────────────────────────────────────

def record_speaking_feedback(user_id: str, slug: str, anchor: Optional[str] = None,
                             context: Optional[dict] = None) -> Optional[str]:
    """A Speaking grammar_recommendation (a detected error) → a -1 grammar signal
    (source=speaking_feedback). Resolves to the article-level KP when no anchor."""
    return record_evidence_safe(
        user_id, kp_type="grammar", ref_slug=slug, anchor=anchor or "",
        source="speaking_feedback", signal=-1, context=context)


def record_srs_review(user_id: str, headword: str, rating: str,
                      context: Optional[dict] = None) -> Optional[str]:
    """A flashcard self-rating → a ±1 vocab signal (source=srs_review). Maps the
    headword to a vocab KP by slug; unmapped words (no vocab_card KP) are skipped."""
    signal = _SRS_SIGNAL.get(rating)
    if signal is None or not headword:
        return None
    return record_evidence_safe(
        user_id, kp_type="vocab", ref_slug=slugify(headword), anchor="",
        source="srs_review", signal=signal, context=context)


def record_microcheck(user_id: str, *, kp_type: str, ref_slug: str, anchor: str = "",
                      correct: bool, context: Optional[dict] = None) -> Optional[str]:
    """A stepper micro-check answer → the HIGHEST-weight, explicit ±1 signal
    (source=microcheck, plan §2.3 Tier-2). Direct 1-1 evidence about one KP."""
    return record_evidence_safe(
        user_id, kp_type=kp_type, ref_slug=ref_slug, anchor=anchor,
        source="microcheck", signal=1 if correct else -1, context=context)


# ── mastery read (canonical, backend-owned) ──────────────────────────────────

class KPEvidenceReadError(RuntimeError):
    """Raised when reading KP mastery or grammar practice events fails."""


_EVIDENCE_IN_CHUNK_SIZE = 100
_MIN_UTC = datetime.min.replace(tzinfo=timezone.utc)


def _clear_grammar_anchor_weaknesses(
    user_id: str,
    items: list[dict],
    read_now: datetime,
    *,
    page_size: int = 1000,
) -> None:
    """Demote weak grammar anchor rows to 'learning' when article-level and
    anchor evidence together clear the decayed chronological debt ledger below
    STRONG_THRESHOLD (Mục 762 · D-945).

    Runs strictly at read time with zero DB writes, leaves `score` untouched,
    leaves article-level (`anchor == ""`) weak rows untouched, and only queries
    `kp_evidence` when at least one grammar anchor row is currently 'weak'.
    On any read failure, logs a warning and keeps existing 'weak' statuses.
    """
    weak_anchor_slugs = {
        it["ref_slug"]
        for it in items
        if it.get("kp_type") == "grammar"
        and it.get("anchor")
        and it.get("status") == "weak"
        and it.get("ref_slug")
    }
    if not weak_anchor_slugs:
        return
    try:
        kp_index = _load_kp_index()
        kp_id_to_slug = {
            kp_id: slug
            for (kt, slug, _anchor), kp_id in kp_index.items()
            if kt == "grammar" and slug in weak_anchor_slugs and kp_id
        }
        if not kp_id_to_slug:
            return

        all_kp_ids = sorted(kp_id_to_slug)
        events_by_slug: dict[str, list[dict]] = {}
        for start in range(0, len(all_kp_ids), _EVIDENCE_IN_CHUNK_SIZE):
            chunk = all_kp_ids[start : start + _EVIDENCE_IN_CHUNK_SIZE]
            rows = fetch_all(
                lambda c=chunk: (
                    supabase_admin.table("kp_evidence")
                    .select("id,kp_id,signal,weight,created_at")
                    .eq("user_id", user_id)
                    .in_("kp_id", c)
                    .order("created_at", desc=False)
                    .order("id")
                ),
                page=page_size,
                label="kp_evidence_grammar_clearance",
            )
            for row in rows:
                slug = kp_id_to_slug.get(row.get("kp_id"))
                if slug:
                    events_by_slug.setdefault(slug, []).append(row)

        cleared_slugs: set[str] = set()
        for slug, evs in events_by_slug.items():
            if not evs:
                continue
            evs_sorted = sorted(
                evs,
                key=lambda r: (
                    _parse_ts(r.get("created_at")) or _MIN_UTC,
                    str(r.get("id") or ""),
                ),
            )
            debt = 0.0
            for r in evs_sorted:
                ts = _parse_ts(r.get("created_at"))
                age_days = max(0.0, (read_now - ts).total_seconds() / 86400.0) if ts is not None else 0.0
                try:
                    signal = float(r.get("signal") or 0)
                    weight = float(r.get("weight") if r.get("weight") is not None else 1.0)
                except (TypeError, ValueError):
                    continue
                debt = max(0.0, debt - signal * weight * _decay(age_days))
            if debt < STRONG_THRESHOLD:
                cleared_slugs.add(slug)

        if not cleared_slugs:
            return
        for it in items:
            if (
                it.get("kp_type") == "grammar"
                and it.get("anchor")
                and it.get("status") == "weak"
                and it.get("ref_slug") in cleared_slugs
            ):
                it["status"] = "learning"
    except Exception as e:  # noqa: BLE001 — keep 'weak' statuses on read failure
        logger.warning("[kp] grammar clearance check failed user=%s: %s", user_id, e)


def get_user_mastery(user_id: str, *, status: Optional[str] = None,
                     kp_type: Optional[str] = None, limit: int = 1000,
                     now: Optional[datetime] = None,
                     page_size: int = 1000) -> list[dict]:
    """The learner's KP mastery profile — user_kp_mastery joined to its KP. Each
    item flattens the KP pointer (kp_type/ref_slug/anchor/level) next to the
    read-time decayed score/status. For grammar anchor rows, `status` may differ
    from `score` because positive article-level practice signals (e.g. quiz)
    are counted via the chronological debt ledger before filtering `status` and
    applying `limit`. Read-only; returns [] on any DB error."""
    if limit is not None and limit <= 0:
        return []
    read_now = _parse_ts(now) or datetime.now(timezone.utc)
    step = max(1, page_size)
    out: list[dict] = []
    try:
        offset = 0
        while True:
            # Exponential decay shrinks |score| toward 0: non-weak/non-strong rows
            # can never decay INTO 'weak'/'strong', so DB pre-filtering those
            # two buckets is exact, whereas 'learning' / None must scan 'weak'
            # and 'strong' snapshots so decayed rows transition cleanly.
            q = (supabase_admin.table("user_kp_mastery")
                 .select("kp_id,score,status,evidence_count,last_evidence_at,updated_at,"
                         "knowledge_points(kp_type,ref_slug,anchor,level)")
                 .eq("user_id", user_id))
            if status in ("weak", "strong"):
                q = q.eq("status", status)
            rows = (q.order("updated_at", desc=True)
                    .order("kp_id")
                    .range(offset, offset + step - 1)
                    .execute().data or [])
            for r in rows:
                kp = r.get("knowledge_points") or {}
                if kp_type and kp.get("kp_type") != kp_type:
                    continue
                score, current_status = decay_snapshot_mastery(
                    r.get("score"),
                    r.get("status"),
                    r.get("updated_at") or r.get("last_evidence_at"),
                    now=read_now,
                )
                # {title, category?} so the frontend shows a real title and can deep-link
                # grammar KPs to /grammar/{category}/{slug}.
                meta = kp_registry.label_for(kp.get("kp_type"), kp.get("ref_slug"))
                out.append({
                    "kp_id":            r.get("kp_id"),
                    "kp_type":          kp.get("kp_type"),
                    "ref_slug":         kp.get("ref_slug"),
                    "anchor":           kp.get("anchor") or "",
                    "level":            kp.get("level") or "",
                    "title":            meta.get("title"),
                    "category":         meta.get("category"),
                    "score":            score,
                    "status":           current_status,
                    "evidence_count":   r.get("evidence_count"),
                    "last_evidence_at": r.get("last_evidence_at"),
                })
            if len(rows) < step:
                break
            offset += step
    except Exception as e:  # noqa: BLE001
        logger.warning("[kp] get_user_mastery failed user=%s: %s", user_id, e)
        raise KPEvidenceReadError("Chưa đọc được dữ liệu nắm vững lúc này.") from e

    _clear_grammar_anchor_weaknesses(user_id, out, read_now, page_size=step)
    if status:
        out = [it for it in out if it["status"] == status]
    if limit is not None:
        out = out[:limit]
    return out


def _append_grammar_practice_rows(
    batch: list[dict],
    sink: dict[str, list[dict]],
    id_to_meta: Optional[dict[str, tuple[str, str]]],
    *,
    fallback_user_id: Optional[str] = None,
    db=None,
) -> Optional[dict[str, tuple[str, str]]]:
    for r in batch:
        kp = r.get("knowledge_points")
        kp_type_val = kp.get("kp_type") if isinstance(kp, dict) else None
        ref_slug = kp.get("ref_slug") if isinstance(kp, dict) else None
        if not ref_slug and r.get("kp_id"):
            if id_to_meta is None:
                id_to_meta = {
                    kp_id: (kt, slug)
                    for (kt, slug, _anchor), kp_id in _load_kp_index(db=db).items()
                }
            kp_type_val, ref_slug = id_to_meta.get(r["kp_id"], (None, None))
        if kp_type_val != "grammar" or not ref_slug:
            continue
        uid = str(r.get("user_id") or fallback_user_id or "")
        if not uid:
            continue
        sink.setdefault(uid, []).append({
            "ref_slug": ref_slug,
            "source": r.get("source"),
            "signal": r.get("signal"),
            "weight": r.get("weight"),
            "created_at": r.get("created_at"),
        })
    return id_to_meta


def get_recent_grammar_practice_events(
    user_id: str,
    since_iso: str,
    *,
    page_size: int = 1000,
    db=None,
) -> list[dict]:
    """Read direct grammar practice `kp_evidence` rows (`quiz`, `microcheck`,
    `exam_right`/`exam_wrong`) for `user_id` since `since_iso`. Best-effort:
    returns [] on any DB/schema error so dashboard/admin callers never fail."""
    if not user_id:
        return []
    return get_recent_grammar_practice_events_for_users(
        [user_id], since_iso, page_size=page_size, db=db,
    ).get(str(user_id), [])


def get_recent_grammar_practice_events_for_users(
    user_ids: list[str],
    since_iso: str,
    *,
    page_size: int = 1000,
    chunk_size: int = 100,
    db=None,
) -> dict[str, list[dict]]:
    """Batched read of direct grammar practice `kp_evidence` rows across many
    learners since `since_iso`. Raises KPEvidenceReadError on any DB/schema error."""
    ids = list(dict.fromkeys(str(uid) for uid in user_ids if uid))
    if not ids:
        return {}
    client = db if db is not None else supabase_admin
    events_by_user: dict[str, list[dict]] = {}
    id_to_meta: Optional[dict[str, tuple[str, str]]] = None
    sources = sorted(GRAMMAR_CLEARANCE_SOURCES)
    try:
        for start in range(0, len(ids), chunk_size):
            chunk = ids[start:start + chunk_size]
            offset = 0
            while True:
                q = (
                    client.table("kp_evidence")
                    .select("user_id,kp_id,source,signal,weight,created_at,knowledge_points(kp_type,ref_slug)")
                )
                q = q.eq("user_id", chunk[0]) if len(chunk) == 1 else q.in_("user_id", chunk)
                batch = (
                    q.in_("source", sources)
                    .gte("created_at", since_iso)
                    .order("created_at", desc=False)
                    .order("id")
                    .range(offset, offset + page_size - 1)
                    .execute()
                    .data or []
                )
                id_to_meta = _append_grammar_practice_rows(
                    batch,
                    events_by_user,
                    id_to_meta,
                    fallback_user_id=chunk[0] if len(chunk) == 1 else None,
                    db=db,
                )
                if len(batch) < page_size:
                    break
                offset += page_size
    except Exception as e:  # noqa: BLE001
        logger.warning("[kp] get_recent_grammar_practice_events_for_users failed: %s", e)
        raise KPEvidenceReadError("Chưa đọc được lịch sử luyện ngữ pháp lúc này.") from e
    return events_by_user
