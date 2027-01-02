"""Pydantic models for Writing Coach saved feedback and AI grader output.

Matches TECHNICAL_SPEC.md Section 4 schema. Schema serializes/deserializes via
the `feedback_json` JSONB column on `writing_feedback` (migration 033).

Conditional analysis fields populate based on `analysis_level`:
  Level 1 — only mistakeAnalysis (others = None)
  Level 2 — + coherenceAnalysis
  Level 3 — + ideaDevelopmentAnalysis, counterargumentAnalysis (T2 only)
  Level 4-5 — + lexicalAnalysis, sentenceStructureAnalysis

Sprint 2.7c added `LEVEL_REQUIRED_FIELDS` + `validate_level_coverage` so
post-grading we can warn (not raise) when a level's expected sections are
missing. The cumulative-prompt refactor pushed the section coverage
contract into the prompt loader's LEVEL_SECTIONS map; this module mirrors
that contract on the OUTPUT side so an LLM that drops a section gets
caught in monitoring before students see it.
"""

import logging
from enum import Enum
from typing import List, Literal, Optional

from pydantic import BaseModel, Field, conint, confloat, field_validator, model_validator

logger = logging.getLogger(__name__)


# ── Sprint 2.7a — grading tier ────────────────────────────────────────

class GradingTier(str, Enum):
    """Grading depth tier (Sprint 2.7a foundation; Quick removed 2.7a.1).

    standard   — Pro model, full 12-section analysis. The only tier that
                 runs an actual Gemini call today.
    quick      — Removed in Sprint 2.7a.1. The 5-section subset conflicted
                 with Levels L3-L5 which target sections Quick dropped
                 (counterargument, lexical, sentence-structure). The enum
                 value stays so legacy rows + Postgres `grading_tier_enum`
                 don't need a destructive migration; the API layer rejects
                 with 400 and the grader raises ValueError as defence-in-
                 depth.
    deep       — Pro multi-pass + sentence rewrite. Sprint 2.7b (reserved).
    instructor — AI Standard + human edit + note. Sprint 2.7c (reserved).

    Reserved values raise NotImplementedError in the grader until 2.7b/c
    land. Legacy enum value stays so migration 044 + the database enum
    type don't churn; pruning Postgres enum values is a destructive,
    multi-step operation we explicitly chose not to do (TECH_DEBT #36).
    """
    QUICK = "quick"          # removed 2.7a.1; enum value retained
    STANDARD = "standard"
    DEEP = "deep"
    INSTRUCTOR = "instructor"


# ── Sub-types ─────────────────────────────────────────────────────────

class SuggestionInstructionExample(BaseModel):
    """Suggestion với hướng dẫn + ví dụ cụ thể.

    Tolerant of Gemini occasionally returning a plain string instead of the
    {instruction, example} object the schema requires. Strings are coerced
    to {instruction: <str>, example: ""}; the prompt's strict-format rules
    drive the correct shape long-term while this validator absorbs edge
    cases (W2.1 patch — production essay f5b9e78b regression).
    """
    instruction: str
    example: str = ""

    @model_validator(mode="before")
    @classmethod
    def _coerce_string_to_object(cls, data):
        if isinstance(data, str):
            return {"instruction": data, "example": ""}
        return data


class CriteriaFeedback(BaseModel):
    """Feedback cho 1 trong 4 IELTS criteria."""
    title: str
    explanation: str
    feedback: str
    bandScore: conint(ge=0, le=9)


class CriteriaFeedbackBundle(BaseModel):
    """All 4 IELTS criteria scores bundled."""
    mainCriterion: CriteriaFeedback           # Task Response (T2) hoặc Task Achievement (T1)
    coherenceCohesion: CriteriaFeedback
    lexicalResource: CriteriaFeedback
    grammaticalRange: CriteriaFeedback


class KeyTakeaways(BaseModel):
    strengths: List[str]
    areasForImprovement: List[str]


class MistakeAnalysis(BaseModel):
    original: str
    mistakeType: str
    explanation: str
    suggestion: str
    criterion: str


class IdeaDevelopmentAnalysis(BaseModel):
    paragraph: int
    originalIdea: str
    issue: str
    explanation: str
    suggestion: SuggestionInstructionExample


class CoherenceAnalysisItem(BaseModel):
    location: str = ""  # Default empty; Gemini sometimes omits this field
    issue: str
    explanation: str
    suggestion: SuggestionInstructionExample


class ContextInsertion(BaseModel):
    """Where + why a counterargument should be inserted.

    Tolerant of Gemini's occasional bare-string returns or partial dicts
    (W3.3 patch — production essay 1eccf880 regression where the field
    came through as part of a hallucinated parent shape).
    """
    insertionPoint: str = ""
    reasoning: str = ""

    @model_validator(mode="before")
    @classmethod
    def _coerce_string_or_partial(cls, data):
        if isinstance(data, str):
            return {"insertionPoint": data, "reasoning": ""}
        if data is None or not isinstance(data, dict):
            return {"insertionPoint": "", "reasoning": ""}
        return data


class CounterargumentAnalysis(BaseModel):
    """Counterargument feedback (Task 2 only).

    W3.3 patch: Gemini occasionally returns a hallucinated shape
    (e.g. {"promptType": "Discuss both views..."}) rather than the
    full {isPresent, feedback, suggestion, context} contract. We
    drop unknown fields, default missing required ones, and never
    crash the grading pipeline on this section alone — a partial
    counterargumentAnalysis is much less harmful than a failed essay.
    """
    isPresent: bool = False
    feedback: str = ""
    suggestion: str = ""
    context: ContextInsertion = Field(default_factory=ContextInsertion)

    @model_validator(mode="before")
    @classmethod
    def _normalize_malformed(cls, data):
        if data is None or not isinstance(data, dict):
            return {
                "isPresent": False,
                "feedback": "",
                "suggestion": "",
                "context": {"insertionPoint": "", "reasoning": ""},
            }
        # Pick known fields, drop unknown (e.g. Gemini's "promptType").
        # Missing fields fall back to the field defaults above.
        return {
            "isPresent":  data.get("isPresent", False),
            "feedback":   data.get("feedback", ""),
            "suggestion": data.get("suggestion", ""),
            "context":    data.get("context", {"insertionPoint": "", "reasoning": ""}),
        }


class WordToUpgradeItem(BaseModel):
    original: str
    context: str
    suggestions: List[str]
    category: str


class LexicalAnalysis(BaseModel):
    wordsToUpgrade: List[WordToUpgradeItem]


class AIContentAnalysis(BaseModel):
    likelihood: conint(ge=0, le=100)
    explanation: str


# ── Main schema ───────────────────────────────────────────────────────

class WritingFeedback(BaseModel):
    """Full IELTS writing feedback, including reviewed and composed versions.

    Matches TECHNICAL_SPEC.md Section 4. Conditional fields populate per
    analysis_level (Level 1 minimal → Level 5 full).
    """

    # Core fields for all levels
    overallBandScore: confloat(ge=0, le=9)
    overallBandScoreSummary: str
    keyTakeaways: KeyTakeaways
    criteriaFeedback: CriteriaFeedbackBundle
    mistakeAnalysis: List[MistakeAnalysis]
    # Teachers may omit this estimate without replacing it with a guess.
    aiContentAnalysis: Optional[AIContentAnalysis] = None
    improvedEssay: str

    # Conditional (None on Level 1)
    ideaDevelopmentAnalysis: Optional[List[IdeaDevelopmentAnalysis]] = None
    coherenceAnalysis: Optional[List[CoherenceAnalysisItem]] = None
    counterargumentAnalysis: Optional[CounterargumentAnalysis] = None
    lexicalAnalysis: Optional[LexicalAnalysis] = None

    # `sentenceStructureAnalysis` carries TWO shapes since Phase 1.5c
    # (2026-05-06 PM):
    #
    #   • Legacy (level 4/5, no history block):
    #       {"sentenceUpgrades": [{original, rewritten, explanation}, ...]}
    #     Emitted by the L4/L5 system prompts (system_l4_*.md +
    #     system_l5_*.md).  Consumed by writing_word_exporter +
    #     templates/writing/output.html.j2 which both detect this
    #     shape via the `sentenceUpgrades` key.
    #
    #   • Phase 1.5c (history-aware, ≥5 graded essays):
    #       {"summary", "common_issues":[{pattern,count,examples}],
    #        "complexity_indicator", "current_essay_observation",
    #        "focus_theme":{title, why, this_week_practice}}
    #     Emitted when format_history_for_prompt's SS block instructs
    #     Gemini to override the legacy shape.  Consumed by the
    #     student-facing renderer in writing-result.html.
    #
    # Field is `Optional[dict]` rather than a strict Pydantic class so
    # both shapes parse without a Union type — every consumer
    # discriminates on the `summary` vs `sentenceUpgrades` key.
    sentenceStructureAnalysis: Optional[dict] = None

    # Phase 1.5 forward-compatibility — None on Phase 1.
    # Phase 1.5a (recurringPatterns): the grader prompt now instructs
    # Gemini to emit `{summary, improvements, stillRecurring}` when the
    # student has ≥5 graded essays; otherwise this stays null.
    bandTrajectoryAnalysis: Optional[dict] = None
    recurringPatterns: Optional[dict] = None


class GeneratedWritingFeedback(WritingFeedback):
    """Provider output must still include the estimate required by its prompt."""

    aiContentAnalysis: AIContentAnalysis


# ── Sprint 2.7b — Deep tier (multi-pass + sentence rewrite) ───────────

class SentenceRewrite(BaseModel):
    """Pass 3 output: a rewrite of one sentence that contained mistakes.

    Sprint 2.7b. The rewrite addresses every mistake whose index appears
    in `mistakes_addressed` and stays close to the student's original
    register (per Rule 5 — improved-essay realism cap of +1.5 bands).
    `mistakes_addressed` indexes into the merged `mistakeAnalysis` list
    on the parent `WritingFeedbackDeep`.
    """
    original_sentence: str
    rewritten_sentence: str
    mistakes_addressed: List[int] = Field(default_factory=list)
    rationale: str = ""


class CriterionAdjustments(BaseModel):
    """Pass 2 band-score adjustments. Each field is the new value the
    refinement pass wants applied (or None to leave Pass 1's score
    unchanged). Names mirror the nested CriteriaFeedbackBundle keys.
    """
    overall: Optional[float] = None
    mainCriterion: Optional[int] = None
    coherenceCohesion: Optional[int] = None
    lexicalResource: Optional[int] = None
    grammaticalRange: Optional[int] = None


class Pass2Refinement(BaseModel):
    """Pass 2 (refinement) Gemini output — Sprint 2.7b.

    The refinement pass is a delta against Pass 1, not a re-grade.
    Empty arrays + all-None adjustments mean "Pass 1 was correct, no
    changes" — that is the expected outcome for ~well-written essays
    and the prompt explicitly tells the model never to invent changes
    just to look productive.
    """
    band_score_adjustments: CriterionAdjustments = Field(default_factory=CriterionAdjustments)
    added_mistakes: List[MistakeAnalysis] = Field(default_factory=list)
    removed_mistake_indexes: List[int] = Field(default_factory=list)
    rationale: str = ""


class Pass3Rewrites(BaseModel):
    """Pass 3 (sentence rewrite) Gemini output — Sprint 2.7b."""
    sentence_rewrites: List[SentenceRewrite] = Field(default_factory=list)


class WritingFeedbackDeep(GeneratedWritingFeedback):
    """Deep tier output — Sprint 2.7b.

    Extends GeneratedWritingFeedback (the Standard 12-section schema) with two
    Deep-only fields. Subclassing keeps the existing persistence path
    (`fb.criteriaFeedback.mainCriterion.bandScore` etc.) unchanged
    when the row was graded in Deep — `essay_service._bg_grade_essay`
    pulls from the same nested fields.

      sentenceRewrites    — Pass 3 output, one rewrite per sentence
                            that contained a mistake.
      pass2_refinements   — raw Pass 2 output (adjustments + rationale)
                            stored alongside for transparency. Frontend
                            shows the rationale string; the rest is
                            kept for audit/debugging.
    """
    sentenceRewrites: List[SentenceRewrite] = Field(default_factory=list)
    pass2_refinements: Optional[Pass2Refinement] = None


# ── Input/config types ────────────────────────────────────────────────

_CHART_TYPES = {'line', 'bar', 'pie', 'table', 'map', 'process', 'mixed'}


def _coerce_to_text(v, cap: int) -> Optional[str]:
    """Flatten a value the LLM may return as a dict/list/number into a plain
    string, capped at `cap` chars. Gemini frequently structures fields we
    declared as strings (e.g. axes_or_categories → {"comparison": ..., "areas":
    [...]}); coercing here keeps a valid, human-readable answer key instead of
    failing the whole extraction. None stays None."""
    if v is None:
        return None
    if isinstance(v, str):
        s = v
    elif isinstance(v, (list, tuple)):
        s = "; ".join(x for x in ((_coerce_to_text(i, cap) or "") for i in v) if x)
    elif isinstance(v, dict):
        s = "; ".join(f"{k}: {_coerce_to_text(val, cap)}" for k, val in v.items())
    else:
        s = str(v)
    return s[:cap]


MAX_KEY_FEATURES = 24  # a map lists one change per line
MAX_NOTABLE_DATA = 40
MAX_FEATURE_CHARS = 500
MAX_DATA_LABEL_CHARS = 200
MAX_DATA_VALUE_CHARS = 80
MAX_DATA_UNIT_CHARS = 40


class PromptImageDataPoint(BaseModel):
    """One salient figure from a Task 1 chart, for accuracy checking."""
    label: str = Field(..., max_length=MAX_DATA_LABEL_CHARS)
    value: str = Field(..., max_length=MAX_DATA_VALUE_CHARS)
    unit:  Optional[str] = Field(None, max_length=MAX_DATA_UNIT_CHARS)

    @field_validator("label", "value", "unit", mode="before")
    @classmethod
    def _stringify(cls, v):
        # A numeric value ("45") often arrives as an int/float from the model.
        return v if v is None or isinstance(v, str) else str(v)


class PromptImageAnalysis(BaseModel):
    """Verified Task 1 "answer key" extracted once from the prompt chart and
    admin-reviewed (see docs/WRITING_TASK1_ANALYSIS_SPEC.md). Stored on
    writing_prompts.prompt_image_analysis and snapshotted onto the essay; the
    grader injects it to anchor Task Achievement accuracy. `key_features` is what
    a band-9 response must cover; `notable_data` are the checkable figures. For
    map/process visuals `notable_data` may be empty and `grading_note` tells the
    grader to lean on the image (which is still sent multimodally).

    The before-validators coerce the LLM's shape variance (dict/list/number where
    we want a string, an off-list chart_type) into the declared schema so a
    slightly-structured response still yields a usable key instead of failing."""

    chart_type: Literal[
        'line', 'bar', 'pie', 'table', 'map', 'process', 'mixed'
    ] = 'mixed'
    overview: str = Field(..., max_length=2000)
    key_features: List[str] = Field(default_factory=list, max_length=MAX_KEY_FEATURES)
    notable_data: List[PromptImageDataPoint] = Field(default_factory=list, max_length=MAX_NOTABLE_DATA)
    axes_or_categories: Optional[str] = Field(None, max_length=1500)
    grading_note: Optional[str] = Field(None, max_length=1000)

    @field_validator("chart_type", mode="before")
    @classmethod
    def _known_chart_type(cls, v):
        return v if isinstance(v, str) and v in _CHART_TYPES else 'mixed'

    @field_validator("overview", mode="before")
    @classmethod
    def _overview_text(cls, v):
        return _coerce_to_text(v, 2000)

    @field_validator("axes_or_categories", mode="before")
    @classmethod
    def _axes_text(cls, v):
        return _coerce_to_text(v, 1500)

    @field_validator("grading_note", mode="before")
    @classmethod
    def _note_text(cls, v):
        return _coerce_to_text(v, 1000)

    @field_validator("key_features", mode="before")
    @classmethod
    def _feature_texts(cls, v):
        if not isinstance(v, (list, tuple)):
            return v
        out = [_coerce_to_text(item, MAX_FEATURE_CHARS) for item in v]
        return [s for s in out if s]


class ExtractedPromptImageAnalysis(PromptImageAnalysis):
    """What the vision model returned, trimmed to the answer-key limits.

    One change too many on a map, one blank cell, or a 41-char unit used to
    reject the whole extraction after every paid retry. The admin still reviews
    the result (with explicit warnings stored in prompt_image_analysis_error),
    and an admin edit over a limit is still refused with 422."""

    @field_validator("key_features", mode="before")
    @classmethod
    def _trim_features(cls, v):
        if not isinstance(v, list):
            return v
        return [
            t.strip()
            for t in (_coerce_to_text(i, MAX_FEATURE_CHARS) for i in v)
            if t and t.strip()
        ][:MAX_KEY_FEATURES]

    @field_validator("notable_data", mode="before")
    @classmethod
    def _trim_data(cls, v):
        if not isinstance(v, list):
            return v
        rows = []
        for row in v:
            if not isinstance(row, dict):
                continue
            label = (_coerce_to_text(row.get("label"), MAX_DATA_LABEL_CHARS) or "").strip()
            value = (_coerce_to_text(row.get("value"), MAX_DATA_VALUE_CHARS) or "").strip()
            if not label or not value:
                continue
            unit = (_coerce_to_text(row.get("unit"), MAX_DATA_UNIT_CHARS) or "").strip() or None
            rows.append({"label": label, "value": value, "unit": unit})
        return rows[:MAX_NOTABLE_DATA]


class GraderConfig(BaseModel):
    """Configuration for grade_essay() call."""

    task_type: Literal['task1_academic', 'task1_general', 'task2']
    # Defense-in-depth size caps — router validates first; this layer
    # protects direct callers (BG re-grade, future scripts) (W2.2 audit).
    prompt_text: str = Field(..., max_length=5000)
    essay_text:  str = Field(..., max_length=10000)

    # Bug-2 fix — authoritative, deterministic body word count computed in
    # backend code (len(text.split())). Fed to the grader so the LLM applies
    # the Rule 2 word-count caps to the REAL count instead of self-counting
    # (LLMs tokenize, not word-split → under-count → unfair Task Response /
    # Task Achievement penalty). None → the grader falls back to counting
    # essay_text itself (keeps pre-fix direct callers / tests working).
    word_count: int | None = None

    analysis_level: conint(ge=1, le=5)
    form_of_address: Literal['bạn', 'em', 'anh', 'chị'] = 'em'
    selected_model: Literal[
        'gemini-2.5-pro', 'gemini-2.5-flash',
        'gemini-3.5-flash', 'gemini-3.8-flash',
    ] = 'gemini-2.5-pro'

    # Sprint 2.7a — grading depth tier. Default 'standard' so historical
    # callers and existing tests keep their pre-2.7a behaviour. Quick
    # tier overrides `selected_model` internally inside the grader (Quick
    # always uses GEMINI_FLASH_MODEL regardless of this field's value).
    grading_tier: GradingTier = GradingTier.STANDARD

    # Sprint W-L3 — when grading_tier == INSTRUCTOR, the AI pass depth to run
    # underneath: STANDARD (1-pass) or DEEP (3-pass). Lets a teacher pick the
    # AI depth while the essay still routes to the instructor review queue.
    # Ignored unless grading_tier is INSTRUCTOR. Default STANDARD = the
    # pre-feature behaviour (instructor tier always ran a single Standard pass).
    instructor_ai_tier: GradingTier = GradingTier.STANDARD

    # Phase 1.5a (recurring-patterns aggregator): pre-aggregated dict
    # produced by services.writing_history.get_recurring_patterns(),
    # consumed by services.writing_history.format_history_for_prompt()
    # inside _build_user_prompt. None when the student has <5 essays
    # OR when the history lookup failed (degrade-to-no-history is
    # intentional — see writing_history.py).
    history: Optional[dict] = None

    # Phase 1.5b (band-trajectory aggregator): pre-aggregated dict
    # produced by services.writing_history.get_band_trajectory(),
    # passed alongside `history` into format_history_for_prompt().
    # Same threshold + degrade-on-failure semantics. Kept as a
    # parallel field rather than nested under `history` so the
    # Phase 1.5a contract on `history` stays unchanged.
    trajectory: Optional[dict] = None

    # Phase 1.5c (sentence-structure history aggregator): pre-aggregated
    # dict produced by services.writing_history.get_sentence_structure_history().
    # Mirrors `history` / `trajectory` — same threshold, same
    # degrade-on-failure. Drives Gemini's emission of the structured
    # Phase-1.5c shape on `feedback_json.sentenceStructureAnalysis`
    # (overriding the L4/L5 system prompt's legacy `{sentenceUpgrades:
    # [...]}` shape — see `format_history_for_prompt` for the
    # explicit override instruction).
    sentence_structure: Optional[dict] = None

    # Sprint 19.3.5 — Task 1 Academic chart/graph/diagram image. The
    # essay-level snapshot URL (writing_essays.prompt_image_url, Supabase Storage).
    # When present + task_type=='task1_academic', the grader fetches the
    # bytes and sends them to Gemini as a multimodal Part so the AI can
    # judge description accuracy. Missing/fetch-failure → text-only +
    # caveat (D7). Ignored for task1_general / task2.
    prompt_image_url: Optional[str] = None

    # Stale-snapshot fallback: the source prompt's CURRENT image (resolved via
    # the essay→assignment→prompt link at grade time). The grader tries this
    # ONLY when `prompt_image_url` above is missing or fails to fetch — it covers
    # essays whose prompt chart was replaced/deleted after submission, so the
    # snapshot URL 404s while the prompt still points at a live image. None for
    # non-task1_academic and for essays with no assignment/prompt link.
    prompt_image_url_fallback: Optional[str] = None

    # Verified Task 1 "answer key" (PromptImageAnalysis, serialized to dict).
    # Present ONLY for task1_academic essays whose source prompt has a
    # REVIEWED analysis (safety gate — un-reviewed extraction never grades).
    # The grader injects it to anchor Task Achievement accuracy; the chart image
    # is still sent alongside (augment, not replace). None = grade as before.
    prompt_image_facts: Optional[dict] = None

    # Telemetry-only context. Excluded from serialization so it can never leak
    # into a prompt or persisted grading payload.
    usage_user_id: Optional[str] = Field(default=None, exclude=True)
    usage_student_id: Optional[str] = Field(default=None, exclude=True)
    usage_resource_id: Optional[str] = Field(default=None, exclude=True)
    usage_event_prefix: Optional[str] = Field(default=None, exclude=True)


class GradingResult(BaseModel):
    """Wrapper around feedback + metadata.

    `feedback` is a WritingFeedback. Sprint 2.7a accepted WritingFeedbackQuick
    here too via a BaseModel union; Sprint 2.7a.1 removed Quick so the
    only live shape is WritingFeedback again. The base-class type hint
    is preserved (rather than narrowed to `WritingFeedback`) so future
    Deep/Instructor tier subclasses can flow through without re-touching
    this signature.
    """

    feedback: BaseModel

    model_used: str
    tokens_input: Optional[int] = None
    tokens_output: Optional[int] = None
    # Included in tokens_output for the historical writing_feedback contract;
    # retained separately so the canonical usage ledger can avoid double count.
    thinking_tokens: Optional[int] = None
    cost_usd: Optional[float] = None
    grading_duration_ms: int
    prompt_version: str

    # Sprint 2.7a — surface tier on the result so callers (essay_service
    # persistence, future telemetry) can introspect without re-reading
    # the writing_essays row. Mirrors the value on GraderConfig.
    grading_tier: GradingTier = GradingTier.STANDARD

    # Sprint 2.7b — Deep tier per-pass metadata (timing, tokens, cost,
    # counts of refinements/rewrites). Empty {} for Standard tier; the
    # existing flat fields (model_used, tokens_input/output, cost_usd,
    # grading_duration_ms) cover Standard's single-pass story. Persisted
    # to `writing_essays.grading_tier_metadata` JSONB column. Keys
    # documented on that column's COMMENT (migration 046).
    tier_metadata: dict = Field(default_factory=dict)

    # PC-J164 — every provider call behind this result, in order: provider,
    # model, status, error_code, tokens, cost_usd, served (+ pass for Deep).
    # cost_usd above is their sum, so rejected attempts are counted.
    # Persisted to writing_feedback.provenance by essay_service.
    grading_attempts: list[dict] = Field(default_factory=list)

    # PC-J218 — True when a billed call in grading_attempts has no cost (model
    # without a price, usage missing, or cut off in flight): cost_usd is then a
    # lower bound, never an estimate. unpriced_models names the models that
    # returned usage without a price. ai_usage_logs stays the reconciliation
    # source. Recorded in writing_feedback.provenance only when True.
    cost_incomplete: bool = False
    unpriced_models: list[str] = Field(default_factory=list)

    # Allow the BaseModel union (WritingFeedback OR WritingFeedbackDeep
    # in 2.7b; previously WritingFeedbackQuick before 2.7a.1's revert)
    # to flow through without strict-mode rejecting the subclass.
    model_config = {"arbitrary_types_allowed": True}


# ── Sprint 2.7c — cumulative level coverage contract ─────────────────
#
# Mirrors `WritingPromptLoader.LEVEL_SECTIONS` on the OUTPUT side. The
# loader instructs Gemini what sections to produce per level; this
# constant lets us check after grading whether the expected sections
# actually came through. Names use the ACTUAL `WritingFeedback`
# attribute names (anti-pattern #23 — reuse existing fields, don't
# fragment with L-suffixed variants).
#
# Always-on fields not listed here (overallBandScore, criteriaFeedback,
# mistakeAnalysis, keyTakeaways, aiContentAnalysis, improvedEssay) are
# required by GeneratedWritingFeedback, so the provider parser would have
# rejected a response missing them upstream. We list only the
# Optional fields that become required-at-this-level under the
# cumulative contract.
#
# `counterargumentAnalysis` is T2-only; `validate_level_coverage`
# accepts a `task_type` parameter so a T1 essay at L3+ doesn't trigger
# a spurious warning when its counterargument is rightfully None.

LEVEL_REQUIRED_FIELDS: dict[int, list[str]] = {
    1: [],
    2: ["coherenceAnalysis"],
    # Sprint W-L3 — L3 swapped counterargument → sentence-structure; mirrors
    # writing_prompt_loader.LEVEL_SECTIONS. counterargumentAnalysis moves to L4.
    3: ["coherenceAnalysis", "ideaDevelopmentAnalysis", "sentenceStructureAnalysis"],
    4: ["coherenceAnalysis", "ideaDevelopmentAnalysis", "counterargumentAnalysis",
        "lexicalAnalysis", "sentenceStructureAnalysis"],
    5: ["coherenceAnalysis", "ideaDevelopmentAnalysis", "counterargumentAnalysis",
        "lexicalAnalysis", "sentenceStructureAnalysis"],
}


def validate_level_coverage(
    feedback: "WritingFeedback",
    level: int,
    task_type: Optional[str] = None,
) -> list[str]:
    """Return a list of expected-but-missing field names for `level`.

    Logs a warning per missing field but DOES NOT raise — an LLM that
    occasionally drops a section is a quality-monitoring signal, not a
    show-stopper for the student. Reject-on-missing would be worse UX
    than rendering with a missing section.

    Returns the list of missing field names so the caller can decide
    whether to surface it (e.g., admin dashboard counter, alert if
    rate exceeds threshold). An empty list means full coverage.

    `task_type`: when provided and starts with "task1", the
    `counterargumentAnalysis` field is excluded from the L4+ required
    set (T1 has no counterargument concept).
    """
    if level not in LEVEL_REQUIRED_FIELDS:
        return []

    required = list(LEVEL_REQUIRED_FIELDS[level])
    if task_type and task_type.startswith("task1"):
        required = [f for f in required if f != "counterargumentAnalysis"]

    missing: list[str] = []
    for field_name in required:
        value = getattr(feedback, field_name, None)
        if value is None:
            missing.append(field_name)
            continue
        # Empty list / empty dict counts as missing — Gemini emitted
        # the key but didn't fill it in. The grading prompt explicitly
        # says null vs [] are NOT interchangeable for required sections.
        if isinstance(value, list) and len(value) == 0:
            missing.append(field_name)
        elif isinstance(value, dict) and len(value) == 0:
            missing.append(field_name)

    if missing:
        logger.warning(
            "[level-coverage] L%s grading missing required section(s): %s "
            "(task_type=%s) — surface in monitoring, do not block student",
            level, ", ".join(missing), task_type,
        )
    return missing
