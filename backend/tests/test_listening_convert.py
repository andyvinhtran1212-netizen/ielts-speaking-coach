"""Tests for Sprint 13.4.2 — services/listening_convert.py markdown parser.

Andy's authoring workflow switched from DOCX → Markdown 2026-05-21.
These tests pin the new parser against synthetic fixtures that mirror
Andy's canonical Pilot 01 format element-for-element. When Andy drops
the real ILR_LIS_001 fixtures into the repo, swap the synthetic
fixtures for them (the test surface is small enough that no rewrite is
required — just replace the string literals).

Schema invariant — the output of ``parse_from_text`` matches the
Sprint 13.4 ConvertResult shape so the convert/commit endpoint is
unchanged downstream.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from services import listening_convert as lc


# ── Synthetic Pilot 01 fixtures ────────────────────────────────────────────


QUESTION_PAPER_MD = """\
# IELTS LISTENING — ILR-LIS-001

**Test title:** IELTS Listening Pilot Test 01
**Target band:** 5.5
**Time allowed:** approximately 30 minutes
**Total questions:** 40

---

## INSTRUCTIONS TO CANDIDATES
Read each question carefully before answering.

## INFORMATION FOR CANDIDATES
You will hear the recording once.

---

## SECTION 1

### Questions 1-6

> Complete the form below.
> Write NO MORE THAN TWO WORDS AND/OR A NUMBER for each answer.

#### RIVERSIDE COOKERY SCHOOL — ENROLMENT FORM

- Name: _Daniel Brennan (Example)_
- Street address: _27 Hartfield Road (Example)_
- City: **1** ___________
- Postcode: **2** ___________
- Mobile number: **3** ___________
- Course level: **4** ___________
- Class day: **5** ___________
- Cost (with early-bird discount): £ **6** ___________


### Questions 7-8

> Complete the table below.
> Write ONE WORD ONLY for each answer.

#### 8-WEEK BEGINNER COURSE CONTENT

| Week | Topic |
|---|---|
| Week 1 | Knife skills |
| Week 3 | 7 …………………………………… |
| Week 5 | 8 …………………………………… |


### Questions 9-10

> Answer the questions below.
> Write ONE WORD OR A NUMBER for each answer.

**9.** What is provided by the school free of charge? ___________

**10.** How many students are in each class at maximum? ___________


---

## SECTION 2

### Questions 11-15

> Choose the correct letter, A, B or C.

**11.** The community sports centre was expanded to include:
   - **A** more gym equipment.
   - **B** community programmes.
   - **C** a larger swimming pool.

**12.** What surprised most members about the new café?
   - **A** the pricing.
   - **B** the menu choice.
   - **C** the opening hours.

**13.** Members are encouraged to:
   - **A** book ahead.
   - **B** invite friends.
   - **C** wear new uniforms.

**14.** The crèche is open:
   - **A** weekdays only.
   - **B** weekends only.
   - **C** every day.

**15.** Lockers cost:
   - **A** £1 per visit.
   - **B** £2 per visit.
   - **C** £5 per month.


### Questions 16-20

> Label the plan below.
> Write the correct letter, A-H, next to questions 16-20.

> **Map description:** Floor plan with entrance at south. Reception (F) in centre front. Café (C) to the left of reception; lockers (A) behind the café; changing rooms (D) east of reception; pool (G) to the north; crèche (B) at the north-east corner; gym (E) at the north-west; staff room (H) behind reception.

**Label the locations on the map:**
**16.** Café ___________
**17.** Changing rooms ___________
**18.** Gym ___________
**19.** Pool ___________
**20.** Crèche ___________


---

## SECTION 3

### Questions 21-26

> Choose the correct letter, A, B or C.

**21.** The group's project deadline is:
   - **A** Friday.
   - **B** next Monday.
   - **C** in two weeks.

**22.** Sarah will lead the:
   - **A** survey design.
   - **B** literature review.
   - **C** data analysis.

**23.** The team agreed to meet:
   - **A** twice a week.
   - **B** once a week.
   - **C** as needed.

**24.** Tom is concerned about:
   - **A** the budget.
   - **B** the schedule.
   - **C** the sample size.

**25.** The supervisor recommended:
   - **A** narrowing the scope.
   - **B** adding a control group.
   - **C** changing the topic.

**26.** Results will be presented in:
   - **A** a poster.
   - **B** a video.
   - **C** a seminar.


### Questions 27-30

> Complete the sentences below.
> Write NO MORE THAN TWO WORDS for each answer.

**27.** Before doing any research, the group must submit an ___ application.
**28.** Each interview should last _______ minutes.
**29.** Participants will receive ___ as compensation.
**30.** The pilot survey starts on _______.


---

## SECTION 4

### Questions 31-34

> Complete the notes below.
> Write ONE WORD ONLY for each answer.

#### LECTURE — HISTORY OF PUBLIC LIGHTING

- First gas lights installed in **31** ___________.
- Whale oil was used in the early **32** ___________.
- Electric arc lamps appeared in **33** ___________.
- LED street lights became common after **34** ___________.


### Questions 35-37

> Complete the sentences below.
> Write NO MORE THAN TWO WORDS for each answer.

**35.** The first electric street lighting technology was the ___ lamp.
**36.** Modern street lights reduce energy use by up to ___ per cent.
**37.** Light pollution most affects ___ in coastal areas.


### Questions 38-40

> Complete the summary below.
> Write ONE WORD ONLY for each answer.

Public lighting evolved from oil to gas to electricity. Today, smart
**38** ___________ allow dimming on demand, while sensors detect
**39** ___________ in real time. Cities increasingly favour systems
that minimise environmental **40** ___________.
"""


SCRIPT_ANSWERKEY_MD = """\
# IELTS LISTENING — ILR-LIS-001 — Script & Answer Key

**Test title:** IELTS Listening Pilot Test 01
**Target band:** 5.5
**Accent profile:** BrE, AusE
**Total words:** 2763

## Topic Distribution

| Section | Topic |
|---|---|
| S1 | Cookery class enrolment |
| S2 | Community sports centre orientation |
| S3 | Group project task allocation discussion |
| S4 | Lecture on the history of public lighting systems |

---

## PART A — AUDIO TRANSCRIPT

### SECTION 1 (S1)

**Context:** Phone enquiry about cookery class enrolment
**Register:** polite-transactional
**Word count:** 708

**Speakers:**
- `S1_F1` — Helen (Course coordinator); voice: `[F-BrE-30s-professional]`
- `S1_M1` — Daniel (Customer); voice: `[M-AusE-30s]`

**Audio intro (narrator):**

> You will hear a phone conversation between a man enquiring about cookery classes and the centre coordinator. First, you have some time to look at questions 1 to 6. [pause:30s] Now listen carefully and answer questions 1 to 6.

**Transcript:**

**[F-BrE-30s-professional]**
[emotion:polite] Good afternoon, Riverside Cookery School. Helen speaking.

**[M-AusE-30s]**
[emotion:casual] Oh hi, um, my name's Daniel and I'd like to ask about enrolling. (Q1) I live in Brighton.


### SECTION 2 (S2)

**Context:** Community sports centre orientation talk
**Register:** semi-formal
**Word count:** 680

**Speakers:**
- `S2_M1` — Steve (Centre manager); voice: `[M-BrE-40s-friendly]`

**Audio intro (narrator):**

> You will hear a talk by the manager of a community sports centre.

**Transcript:**

**[M-BrE-40s-friendly]**
Welcome everyone to the centre. (Q11) We've recently added community programmes to our offering.


### SECTION 3 (S3)

**Context:** Three students discussing a project
**Register:** academic-casual
**Word count:** 750

**Speakers:**
- `S3_F1` — Sarah (Student lead); voice: `[F-BrE-20s]`
- `S3_M1` — Tom (Student); voice: `[M-BrE-20s]`

**Audio intro (narrator):**

> You will hear three students discussing a research project.

**Transcript:**

**[F-BrE-20s]**
So the deadline is (Q21) Friday — let's allocate tasks.


### SECTION 4 (S4)

**Context:** University lecture on public lighting history
**Register:** academic
**Word count:** 625

**Speakers:**
- `S4_M1` — Professor Adams; voice: `[M-BrE-50s-academic]`

**Audio intro (narrator):**

> You will hear part of a lecture on the history of public lighting systems.

**Transcript:**

**[M-BrE-50s-academic]**
Public lighting began in (Q31) London in the early gas era.

---

## PART B — ANSWER KEY & MARKING GUIDE

**Marking guide:**
- UK and US spellings both accepted
- Hyphenated words count as one word
- Contractions NOT accepted

### SECTION 1 — Answer Key

| Q# | Answer | Notes | Trap mechanisms |
|---|---|---|---|
| 1 | **Brighton** | City name | paraphrase_t0 |
| 2 | **BN1 6QR** | Self-correction trap; first heard 6QP | self_correction |
| 3 | **07700 900345** | Number sequence | number_sequence |
| 4 | **beginner** | Course level | distractor_synonym |
| 5 | **Tuesday** | Day of week | day_confusion |
| 6 | **95** | Price after discount | math_inference |
| 7 | **sauces** | Week 3 topic | paraphrase_t0 |
| 8 | **pasta** | Week 5 topic | paraphrase_t0 |
| 9 | **apron** | Free items | item_recall |
| 10 | **12** | Class size | number_recall |

### SECTION 2 — Answer Key

| Q# | Answer | Notes | Trap mechanisms |
|---|---|---|---|
| 11 | **B** | community programmes | distractor_in_A |
| 12 | **B** | menu choice | paraphrase_t0 |
| 13 | **A** | book ahead | distractor_synonym |
| 14 | **C** | every day | day_confusion |
| 15 | **A** | £1 per visit | price_distractor |
| 16 | **C** | Café | spatial_relation |
| 17 | **D** | Changing rooms | spatial_relation |
| 18 | **E** | Gym | spatial_relation |
| 19 | **G** | Pool | spatial_relation |
| 20 | **B** | Crèche | spatial_relation |

### SECTION 3 — Answer Key

| Q# | Answer | Notes | Trap mechanisms |
|---|---|---|---|
| 21 | **A** | Friday | day_confusion |
| 22 | **B** | literature review | task_assignment |
| 23 | **B** | once a week | frequency_distractor |
| 24 | **C** | sample size | concern_attribution |
| 25 | **A** | narrow scope | advice_synonym |
| 26 | **C** | seminar | medium_distractor |
| 27 | **library** | Place | place_distractor |
| 28 | **30 / thirty** | Duration | number_alternative |
| 29 | **vouchers** | Compensation | item_recall |
| 30 | **Monday** | Date | day_confusion |

### SECTION 4 — Answer Key

| Q# | Answer | Notes | Trap mechanisms |
|---|---|---|---|
| 31 | **London** | First gas lights | paraphrase_t0 |
| 32 | **1800s** | Whale oil era | date_distractor |
| 33 | **1870s** | Electric arc lamps | date_distractor |
| 34 | **2010** | LED adoption | date_distractor |
| 35 | **brightness** | Arc lamp drawback | attribute_recall |
| 36 | **40 percent** | Energy reduction | number_alternative |
| 37 | **wildlife** | Light pollution impact | category_recall |
| 38 | **sensors** | Smart systems | concept_distractor |
| 39 | **motion** | Sensor target | concept_distractor |
| 40 | **impact** | Environmental concern | category_recall |

### Trap mechanism distribution

| Mechanism | Count |
|---|---|
| paraphrase_t0 | 4 |
| day_confusion | 3 |
"""


# ── Marker stripping ───────────────────────────────────────────────────────


def test_strip_bold_speaker_tag_removed():
    raw = "**[F-BrE-30s-professional]**\n[emotion:polite] Hello there."
    clean = lc.strip_markers(raw)
    assert "[F-" not in clean
    assert "Hello there." in clean
    assert "[emotion:" not in clean


def test_strip_delivery_cues_and_flags():
    raw = "Welcome [pace:slow] to [pause:2s] [hesitate] the centre [breath]."
    clean = lc.strip_markers(raw)
    for marker in ("[pace", "[pause", "[hesitate", "[breath"):
        assert marker not in clean


def test_strip_question_markers():
    raw = "I live in Brighton (Q1) and the postcode is BN1 (Q2)."
    clean = lc.strip_markers(raw)
    assert "(Q1)" not in clean
    assert "(Q2)" not in clean
    assert "Brighton" in clean


# ── Test metadata ──────────────────────────────────────────────────────────


def test_parse_test_metadata_from_h1_and_bold_prefix():
    meta = lc.parse_test_metadata(QUESTION_PAPER_MD, SCRIPT_ANSWERKEY_MD)
    assert meta["test_id"]   == "ILR-LIS-001"
    assert meta["title"]     == "IELTS Listening Pilot Test 01"
    assert meta["band_target"] == 5.5
    assert meta["total_questions"] == 40
    assert meta["total_words"] == 2763
    assert meta["accent_profile"] == ["BrE", "AusE"]
    assert meta["source_format"] == "cambridge_ielts_markdown"


def test_parse_topic_distribution_table():
    themes = lc.parse_topic_distribution(SCRIPT_ANSWERKEY_MD)
    assert themes["s1"].startswith("Cookery")
    assert themes["s2"].startswith("Community")
    assert themes["s4"].startswith("Lecture")


# ── Section splitters ──────────────────────────────────────────────────────


def test_split_qp_sections_returns_4_blocks():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    assert set(sections.keys()) == {1, 2, 3, 4}
    assert "RIVERSIDE COOKERY" in sections[1]
    assert "Label the plan" in sections[2]


def test_split_script_sections_excludes_part_b():
    sections = lc.split_script_sections(SCRIPT_ANSWERKEY_MD)
    assert set(sections.keys()) == {1, 2, 3, 4}
    # PART B answer-key tables must NOT bleed into section 4 transcript.
    assert "Answer Key" not in sections[4]
    assert "London" in sections[4]


# ── Speakers + section metadata + narrator ────────────────────────────────


def test_parse_section_speakers_with_backtick_ids():
    sections = lc.split_script_sections(SCRIPT_ANSWERKEY_MD)
    speakers = lc.parse_section_speakers(sections[1])
    assert len(speakers) == 2
    helen = next(s for s in speakers if s["name"] == "Helen")
    daniel = next(s for s in speakers if s["name"] == "Daniel")
    assert helen["id"] == "S1_F1"
    assert helen["role"] == "Course coordinator"
    assert helen["voice_tag"] == "[F-BrE-30s-professional]"
    assert helen["gender"] == "F"
    assert helen["accent"] == "BrE"
    assert daniel["accent"] == "AusE"


def test_parse_section_metadata_extracts_context_register_word_count():
    sections = lc.split_script_sections(SCRIPT_ANSWERKEY_MD)
    meta = lc.parse_section_metadata(sections[1])
    assert meta["context"] == "Phone enquiry about cookery class enrolment"
    assert meta["register"] == "polite-transactional"
    assert meta["word_count"] == 708


def test_parse_narrator_intro_extracts_blockquote():
    sections = lc.split_script_sections(SCRIPT_ANSWERKEY_MD)
    intro = lc.parse_narrator_intro(sections[1])
    assert intro.startswith("You will hear a phone conversation")
    # Sprint 13.5.5 — audio production markers are stripped at the
    # parse layer so the student player never sees them. The raw
    # blockquote is still recoverable via the transcript metadata.
    assert "[pause:30s]" not in intro
    # The surrounding prose still survives — just the bracketed marker is gone.
    assert "Now listen carefully" in intro


def test_extract_transcript_preserves_markers():
    sections = lc.split_script_sections(SCRIPT_ANSWERKEY_MD)
    raw = lc.extract_transcript(sections[1])
    assert "**[F-BrE-30s-professional]**" in raw
    assert "(Q1)" in raw
    # Cleaned via strip_markers — clean version has none of those.
    clean = lc.strip_markers(raw)
    assert "[F-BrE" not in clean
    assert "(Q1)" not in clean
    assert "Brighton" in clean


# ── Question Paper question blocks ────────────────────────────────────────


def test_parse_question_blocks_section_1_three_blocks():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[1])
    assert [b["q_range"] for b in blocks] == [(1, 6), (7, 8), (9, 10)]
    assert blocks[0]["q_type"] == "dictation_gap_fill"
    assert blocks[2]["q_type"] == "dictation_short_answer"


def test_form_bullet_skips_example_and_captures_six_questions():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[1])
    form = blocks[0]["questions"]
    q_nums = [q["q_num"] for q in form]
    assert q_nums == [1, 2, 3, 4, 5, 6]
    # The example rows (Daniel Brennan, 27 Hartfield Road) must NOT appear.
    prompts = [q["prompt"] for q in form]
    assert all("Daniel Brennan" not in p for p in prompts)
    assert "City" in prompts[0]
    assert "Mobile number" in prompts[2]


# ── P2 — classifier hardening: flow-chart, B1 labelling, qtype marker ──

def test_p2_flow_chart_classify_regex():
    """A3 — 'Complete the flow-chart' → flow_chart_completion (gap-fill grade)."""
    assert lc._classify_instruction("Complete the flow-chart below.") == (
        "dictation_gap_fill", "flow_chart_completion")
    assert lc._classify_instruction("Complete the flowchart") == (
        "dictation_gap_fill", "flow_chart_completion")


def test_p2_b1_labelling_regex_widened():
    """B1 — a describing word between 'the' and the noun no longer falls to
    unknown ('campus map', 'venue plan')."""
    assert lc._classify_instruction("Label the campus map")[0] == "mcq_letter_label"
    assert lc._classify_instruction("Label the venue plan")[0] == "mcq_letter_label"
    assert lc._classify_instruction("Label the plan")[0] == "mcq_letter_label"   # still works


def test_p2_qtype_marker_read_both_forms():
    """Marker read covers both authoring forms; unknown marker → None (fallback)."""
    assert lc._read_qtype_marker("<!-- qtype: flow_chart -->") == (
        "dictation_gap_fill", "flow_chart_completion")
    assert lc._read_qtype_marker("> [type: flow-chart]") == (
        "dictation_gap_fill", "flow_chart_completion")
    assert lc._read_qtype_marker("no marker here") is None
    assert lc._read_qtype_marker("<!-- qtype: nonsense -->") is None


def test_p2_marker_wins_over_regex_fallback():
    """parse_question_blocks: an explicit marker overrides what the regex would
    have guessed; with no marker the regex still classifies (web never depends
    on the marker existing)."""
    with_marker = (
        "### Questions 1-3\n"
        "> Complete the notes below.\n"
        "<!-- qtype: flow_chart -->\n"
        "**1.** Step one ___\n**2.** Step two ___\n**3.** Step three ___\n"
    )
    blk = lc.parse_question_blocks(with_marker)[0]
    assert blk["template_kind"] == "flow_chart_completion"   # marker beat 'notes'

    no_marker = (
        "### Questions 1-3\n"
        "> Complete the flow-chart below.\n"
        "**1.** Step one ___\n**2.** Step two ___\n**3.** Step three ___\n"
    )
    blk2 = lc.parse_question_blocks(no_marker)[0]
    assert blk2["template_kind"] == "flow_chart_completion"  # regex fallback
    assert blk2["q_type"] != "unknown"


# ── P3 — Matching (A1), spec ILR-LIS-056 verbatim format ──────────────

_MATCHING_FIXTURE = (
    "### Questions 16-20\n"
    "> Which role is each volunteer given?\n"
    "> Match each volunteer (Questions 16-20) with the correct role (A-G).\n"
    "> Write the correct letter, A-G, next to questions 16-20.\n"
    "\n"
    "**List of roles:**\n"
    "   - **A** running the fundraising stall\n"
    "   - **B** managing social media\n"
    "   - **C** booking the venue\n"
    "   - **D** designing posters\n"
    "   - **E** contacting sponsors\n"
    "   - **F** organising transport\n"
    "   - **G** keeping accounts\n"
    "**Questions:**\n"
    "**16.** Marcus ___________\n"
    "**17.** Bryony ___________\n"
    "**18.** Carla ___________\n"
    "**19.** Devon ___________\n"
    "**20.** Esme ___________\n"
)


def test_p3_matching_classify_and_bank():
    blk = lc.parse_question_blocks(_MATCHING_FIXTURE)[0]
    assert blk["q_type"] == "matching"
    assert blk["template_kind"] == "matching"
    # Shared A-G bank extracted into metadata for the player dropdown.
    bank = blk["metadata"]["match_options"]
    assert [o["letter"] for o in bank] == list("ABCDEFG")
    assert bank[0]["text"] == "running the fundraising stall"
    assert blk["metadata"]["letter_options"] == list("ABCDEFG")
    # Each volunteer extracted as a question (prompt = the name).
    q_nums = [q["q_num"] for q in blk["questions"]]
    assert q_nums == [16, 17, 18, 19, 20]
    assert "Marcus" in blk["questions"][0]["prompt"]


def test_p3_matching_grades_letter_via_existing_answer_matches():
    """Reuse — a matching answer is a letter, graded case-insensitively by the
    existing grader (no grader change in P3)."""
    from services.listening_test_grader import answer_matches
    assert answer_matches("c", "C", []) is True
    assert answer_matches("A", "C", []) is False


# ── P4 — Multi-select (A2) + heterogeneous sub-block split (real 057 shape) ──

_HETERO_FIXTURE = (
    "### Questions 26-30\n"
    "**List of steps:**\n"
    "   - **A** run a small pilot study\n"
    "   - **B** set quotas for age groups\n"
    "   - **C** give participants an information sheet\n"
    "   - **D** check the scoring against the manual\n"
    "   - **E** report results as a confidence interval\n"
    "\n"
    "> **Questions 26 and 27**\n"
    "> Choose **TWO** letters, A-E.\n"
    "> Which **TWO** steps do the students take **before** collecting data?\n"
    "\n"
    "**26.** ___________\n"
    "**27.** ___________\n"
    "\n"
    "> **Questions 28, 29 and 30**\n"
    "> Choose the correct step (A-E) for each stage. Write the correct letter, A-E.\n"
    "\n"
    "**28.** What they give each participant ___________\n"
    "**29.** What they do when responses are in ___________\n"
    "**30.** How they report the comparison ___________\n"
)


def test_p4_heterogeneous_block_splits_into_multi_plus_matching():
    """One `### Questions 26-30` heading → a mcq_multi pair (26-27) AND a
    matching trio (28-30), sharing the A-E bank (real ILR-LIS-057 shape)."""
    by_range = {b["q_range"]: b for b in lc.parse_question_blocks(_HETERO_FIXTURE)}
    assert (26, 27) in by_range and (28, 30) in by_range
    mm = by_range[(26, 27)]
    assert mm["template_kind"] == "mcq_multi"
    assert mm["metadata"]["choose"] == 2
    assert [o["letter"] for o in mm["metadata"]["match_options"]] == list("ABCDE")
    assert [q["q_num"] for q in mm["questions"]] == [26, 27]      # 2 slots
    mt = by_range[(28, 30)]
    assert mt["template_kind"] == "matching"
    assert [q["q_num"] for q in mt["questions"]] == [28, 29, 30]


def test_p4_clean_single_multi_block_still_works():
    """A clean standalone Choose-TWO block (076-style, no sub-markers) → one
    mcq_multi block (the sub-split is a no-op for single-instruction blocks)."""
    clean = (
        "### Questions 21-22\n"
        "> Choose **TWO** letters, A-E.\n"
        "> Which TWO jobs will the students do?\n"
        "- **A** alpha\n- **B** beta\n- **C** gamma\n- **D** delta\n- **E** epsilon\n"
        "**21.** ___\n**22.** ___\n"
    )
    blocks = lc.parse_question_blocks(clean)
    assert len(blocks) == 1
    assert blocks[0]["template_kind"] == "mcq_multi"
    assert blocks[0]["metadata"]["choose"] == 2
    assert [q["q_num"] for q in blocks[0]["questions"]] == [21, 22]


def test_table_cell_gap_captures_q7_q8():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[1])
    table = blocks[1]["questions"]
    assert [q["q_num"] for q in table] == [7, 8]
    assert all(q["variant"] == "table_cell" for q in table)


def test_short_answer_q9_q10_captured():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[1])
    short = blocks[2]["questions"]
    assert [q["q_num"] for q in short] == [9, 10]
    assert "free of charge" in short[0]["prompt"]


def test_mcq_section_2_captures_5_questions_with_3_options_each():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[2])
    mcq_block = next(b for b in blocks if b["q_range"] == (11, 15))
    assert mcq_block["q_type"] == "mcq_3option"
    q11 = mcq_block["questions"][0]
    assert q11["q_num"] == 11
    assert [opt["letter"] for opt in q11["options"]] == ["A", "B", "C"]
    assert q11["options"][1]["text"].startswith("community programmes")


def test_plan_label_section_2_carries_map_description_and_letter_options():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[2])
    plan = next(b for b in blocks if b["q_range"] == (16, 20))
    assert plan["q_type"] == "mcq_letter_label"
    assert plan["metadata"]["letter_options"] == list("ABCDEFGH")
    assert "Floor plan" in plan["metadata"]["map_description"]
    q_nums = [q["q_num"] for q in plan["questions"]]
    assert q_nums == [16, 17, 18, 19, 20]


# ── Sprint 13.5.9 — custom AI image-generation prompt extraction ──────────


def test_extract_custom_image_prompt_matches_curated_details_block():
    """Sprint 13.5.9 — when Andy embeds a `<details>` block whose
    summary mentions an AI image-generation prompt, the parser must
    surface the body verbatim so the image-gen service can bypass its
    template.
    """
    body = """
**16.** Café ___________

<details>
<summary>📐 <strong>AI image-generation prompt for this map</strong></summary>

## AI Image Generation Prompt — Map for ILR-LIS-001 S2 Q16-20

Generate a clean, IELTS Cambridge-style black-and-white indoor floor plan.

### Visual specifications
- Style: Cambridge IELTS textbook map
- North arrow at top-left
- Aspect ratio: 4:3 landscape

### Letter labels
| Letter | What it labels |
| A | Gym (left behind partition) |
| B | Studio (opposite gym) |

</details>
"""
    prompt = lc._extract_custom_image_prompt(body)
    assert prompt is not None
    assert prompt.startswith("## AI Image Generation Prompt")
    # Markdown structure must be preserved verbatim — tables, headings,
    # lists all kept so the image model receives the full guidance.
    assert "### Visual specifications" in prompt
    assert "| Letter | What it labels |" in prompt
    assert prompt.rstrip().endswith("B | Studio (opposite gym) |")


def test_extract_custom_image_prompt_returns_none_for_non_matching_summary():
    """A `<details>` block whose summary doesn't mention an AI image
    prompt (e.g. "Speaker notes") must be left alone — parser returns
    None so the image-gen service falls back to its template.
    """
    body = """
<details>
<summary>Speaker notes for the examiner</summary>

Keep voice steady throughout S2.

</details>
"""
    assert lc._extract_custom_image_prompt(body) is None


def test_extract_custom_image_prompt_returns_none_when_no_details_block():
    body = "Just a plain plan-label block with no expandable details."
    assert lc._extract_custom_image_prompt(body) is None


def test_extract_custom_image_prompt_picks_first_matching_when_multiple():
    """If a section carries multiple `<details>` blocks, only the first
    one whose summary matches counts — keeps the schema deterministic.
    """
    body = """
<details>
<summary>Notes for examiner</summary>
Ignore me.
</details>

<details>
<summary>AI image-generation prompt v1</summary>
FIRST PROMPT — this is the one we want.
</details>

<details>
<summary>AI image generation prompt v2 (newer)</summary>
SECOND PROMPT — must be ignored.
</details>
"""
    prompt = lc._extract_custom_image_prompt(body)
    assert prompt is not None
    assert "FIRST PROMPT" in prompt
    assert "SECOND PROMPT" not in prompt


def test_extract_custom_image_prompt_tolerates_case_and_punctuation():
    """The summary regex is case-insensitive and tolerant of dashes
    between "image" and "generation" so Andy can vary the phrasing
    across question papers without breaking extraction.
    """
    bodies = [
        "<details><summary>AI Image-Generation Prompt</summary>BODY</details>",
        "<details><summary>ai image generation prompt</summary>BODY</details>",
        "<details><summary>📐 AI Image-Generation Prompt for this map</summary>BODY</details>",
    ]
    for body in bodies:
        assert lc._extract_custom_image_prompt(body) == "BODY"


def test_extract_custom_image_prompt_returns_none_for_empty_body():
    """A matching `<details>` block with a whitespace-only body must
    fall back to None rather than store an empty string — keeps the
    downstream `if custom_prompt:` checks tidy.
    """
    body = """
<details>
<summary>AI image-generation prompt</summary>

</details>
"""
    assert lc._extract_custom_image_prompt(body) is None


def test_extract_custom_image_prompt_ignores_unclosed_details_block():
    """A malformed (unclosed) `<details>` block must be skipped rather
    than greedily eating the rest of the document.
    """
    body = """
<details>
<summary>AI image-generation prompt</summary>
This block never closes...

**Next question block continues here.**
"""
    assert lc._extract_custom_image_prompt(body) is None


def test_plan_label_block_surfaces_custom_prompt_on_metadata():
    """End-to-end: when a `<details>` block sits inside a plan-label
    question block, ``parse_question_blocks`` lifts it onto
    ``metadata.map_image_custom_prompt`` (alongside map_description +
    letter_options).
    """
    section_text = """
### Questions 16-20

> Label the plan below.
> Write the correct letter, A-H, next to questions 16-20.

> **Map description:** Floor plan with entrance at south. Reception in centre.

**16.** Café ___________
**17.** Changing rooms ___________
**18.** Gym ___________
**19.** Pool ___________
**20.** Crèche ___________

<details>
<summary>AI image-generation prompt for this map</summary>

CURATED PROMPT BODY — Cambridge IELTS style, north arrow at top-left.

</details>
"""
    blocks = lc.parse_question_blocks(section_text)
    plan = blocks[0]
    assert plan["q_range"] == (16, 20)
    assert plan["q_type"] == "mcq_letter_label"
    assert plan["metadata"]["map_image_custom_prompt"].startswith(
        "CURATED PROMPT BODY",
    )
    # Existing metadata fields still populated.
    assert plan["metadata"]["letter_options"] == list("ABCDEFGH")
    assert "Floor plan" in plan["metadata"]["map_description"]


def test_plan_label_block_omits_custom_prompt_when_no_details_block():
    """Regression — a plan-label block without a `<details>` block
    must NOT carry ``map_image_custom_prompt`` (keeps the JSON tidy
    and avoids confusing the image-gen service's empty-string check).
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[2])
    plan = next(b for b in blocks if b["q_range"] == (16, 20))
    assert "map_image_custom_prompt" not in plan["metadata"]


def test_non_plan_label_block_never_carries_custom_prompt():
    """Even if a `<details>` block sneaks into an MCQ section, only
    plan-label blocks lift it onto metadata — keeps the schema
    constrained to where the image-gen service can actually use it.
    """
    section_text = """
### Questions 11-15

> Choose the correct letter, A, B or C.

**11.** Test question prompt.
   - **A** option one.
   - **B** option two.
   - **C** option three.

<details>
<summary>AI image-generation prompt</summary>
This must be ignored because the block is not plan-label.
</details>
"""
    blocks = lc.parse_question_blocks(section_text)
    block = blocks[0]
    assert block["q_type"] == "mcq_3option"
    assert "map_image_custom_prompt" not in block["metadata"]


# ── Sprint 13.5.9.1 — HTML-tag strip in summary matcher ────────────────────


def test_extract_custom_image_prompt_handles_emoji_and_strong_tag_summary():
    """Sprint 13.5.9.1 — Andy's real summaries carry an emoji + a
    `<strong>` wrap + a trailing dash hint. The bare regex already
    finds the substring, but stripping inline HTML before the keyword
    search keeps the contract robust against future presentation-only
    markup variation.
    """
    body = (
        "<details>\n"
        "<summary>📐 <strong>AI image-generation prompt for this map</strong> "
        "(click to expand) — use this when re-creating the image for web "
        "publication</summary>\n"
        "\n"
        "ANDY CURATED BODY\n"
        "\n"
        "</details>"
    )
    out = lc._extract_custom_image_prompt(body)
    assert out is not None
    assert "ANDY CURATED BODY" in out


def test_extract_custom_image_prompt_strips_nested_inline_tags_from_summary():
    """A summary that wraps the keyword phrase in nested `<em>` / `<a>` /
    `<span>` elements (so the bare substring is split by tags) must
    still match. Sprint 13.5.9.1's HTML strip turns
    "<em>AI</em> <a>image-generation</a> <span>prompt</span>" into
    "AI  image-generation  prompt" before the keyword regex runs.
    """
    body = (
        "<details>\n"
        '<summary>📐 <em>AI</em> <a href="#">image-generation</a> '
        '<span class="x">prompt</span> for this map</summary>\n'
        "NESTED-TAGS BODY\n"
        "</details>"
    )
    out = lc._extract_custom_image_prompt(body)
    assert out == "NESTED-TAGS BODY"


def test_extract_custom_image_prompt_html_strip_does_not_consume_body():
    """Regression — the HTML-strip is summary-only. Markdown tables,
    lists, headings inside the body must round-trip verbatim.
    """
    body = (
        "<details>\n"
        "<summary>📐 <strong>AI image-generation prompt</strong></summary>\n"
        "\n"
        "## Heading\n"
        "\n"
        "| Letter | Position |\n"
        "| A | gym |\n"
        "| B | studio |\n"
        "\n"
        "- bullet one\n"
        "- bullet two\n"
        "</details>"
    )
    out = lc._extract_custom_image_prompt(body)
    assert out is not None
    assert "## Heading" in out
    assert "| Letter | Position |" in out
    assert out.rstrip().endswith("- bullet two")


def test_summary_completion_section_4_captures_3_gaps():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[4])
    summary = next(b for b in blocks if b["q_range"] == (38, 40))
    assert summary["q_type"] == "dictation_gap_fill"
    q_nums = [q["q_num"] for q in summary["questions"]]
    assert q_nums == [38, 39, 40]


# ── Answer key parse ──────────────────────────────────────────────────────


def test_parse_answer_keys_all_sections_returns_40_total():
    keys = lc.parse_answer_keys(SCRIPT_ANSWERKEY_MD)
    counts = {n: len(keys[n]) for n in (1, 2, 3, 4)}
    assert counts == {1: 10, 2: 10, 3: 10, 4: 10}


def test_answer_key_strips_bold_wrappers_and_captures_traps():
    keys = lc.parse_answer_keys(SCRIPT_ANSWERKEY_MD)
    a1 = next(a for a in keys[1] if a["q_num"] == 1)
    assert a1["answer"] == "Brighton"
    assert "paraphrase_t0" in a1["trap_mechanisms"]
    a2 = next(a for a in keys[1] if a["q_num"] == 2)
    assert a2["answer"] == "BN1 6QR"
    assert "self_correction" in a2["trap_mechanisms"]


def test_answer_key_surfaces_alternatives_split_by_slash():
    keys = lc.parse_answer_keys(SCRIPT_ANSWERKEY_MD)
    a28 = next(a for a in keys[3] if a["q_num"] == 28)
    assert "30" in a28["alternatives"]
    assert "thirty" in a28["alternatives"]


# ── Exercise grouping ─────────────────────────────────────────────────────


def test_build_exercises_one_per_question_block():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[1])
    keys = lc.parse_answer_keys(SCRIPT_ANSWERKEY_MD)
    exercises = lc.build_exercises(blocks, keys[1], section_num=1)
    assert len(exercises) == 3                  # 3 H3 blocks in S1
    assert [e["exercise_type"] for e in exercises] == ["dictation", "dictation", "dictation"]
    assert [e["order_num"] for e in exercises] == [1, 2, 3]
    # Block 1 contains Q1-6 answers.
    block_one_answers = exercises[0]["payload"]["answers"]
    assert {a["q_num"] for a in block_one_answers} == {1, 2, 3, 4, 5, 6}


def test_build_exercises_mcq_block_uses_mcq_type():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[2])
    keys = lc.parse_answer_keys(SCRIPT_ANSWERKEY_MD)
    exercises = lc.build_exercises(blocks, keys[2], section_num=2)
    types = [e["exercise_type"] for e in exercises]
    variants = [e["variant"] for e in exercises]
    assert types == ["mcq", "mcq"]
    assert variants == ["mcq_3option", "mcq_letter_label"]


# ── Accent + CEFR inference ──────────────────────────────────────────────


def test_infer_accent_mono_vs_mixed():
    assert lc.infer_accent_tag([{"accent": "BrE"}]) == "uk_rp"
    assert lc.infer_accent_tag([{"accent": "BrE"}, {"accent": "AusE"}]) == "other"


def test_infer_cefr_levels():
    assert lc.infer_cefr_level(5.5) == "B2"
    assert lc.infer_cefr_level(7.0) == "C1"
    assert lc.infer_cefr_level(None) is None


# ── parse_from_text full round-trip ──────────────────────────────────────


def test_parse_from_text_pilot_01_end_to_end():
    result = lc.parse_from_text(QUESTION_PAPER_MD, SCRIPT_ANSWERKEY_MD)
    assert result["errors"] == []
    assert result["test_metadata"]["test_id"] == "ILR-LIS-001"
    assert len(result["sections"]) == 4

    # 10 questions per section (40 total).
    total_q = sum(len(s["questions"]) for s in result["sections"])
    assert total_q == 40
    # 10 answers per section.
    total_a = sum(len(s["answers"]) for s in result["sections"])
    assert total_a == 40
    # Speakers populated for each section.
    for s in result["sections"]:
        assert s["speakers"], f"section {s['section_num']} missing speakers"
    # Markers stripped from clean transcript; preserved in raw.
    s1 = result["sections"][0]
    assert "[F-BrE" not in s1["transcript_clean"]
    assert "[F-BrE" in s1["transcript_raw"]
    # Themes flow through to titles.
    assert "Cookery" in s1["title"]


def test_parse_from_text_carries_warnings_for_missing_section():
    bad_qp = QUESTION_PAPER_MD.replace("## SECTION 4", "## SECTON 4")  # typo
    result = lc.parse_from_text(bad_qp, SCRIPT_ANSWERKEY_MD)
    assert any("3 sections" in w for w in result["warnings"]) \
        or any("không có question" in w for w in result["warnings"])


def test_parse_from_text_missing_test_id_returns_error():
    bad_qp = QUESTION_PAPER_MD.replace("# IELTS LISTENING — ILR-LIS-001", "# Some other title")
    bad_sa = SCRIPT_ANSWERKEY_MD.replace("ILR-LIS-001", "OTHER")
    bad_sa = bad_sa.replace("# IELTS LISTENING", "# Other")
    result = lc.parse_from_text(bad_qp, bad_sa)
    assert any("Test ID" in e for e in result["errors"])


# ── parse_listening_test bytes entry point ───────────────────────────────


def test_parse_listening_test_decodes_utf8_bytes():
    qp_bytes = QUESTION_PAPER_MD.encode("utf-8")
    sa_bytes = SCRIPT_ANSWERKEY_MD.encode("utf-8")
    result = lc.parse_listening_test(qp_bytes, sa_bytes)
    assert result["test_metadata"]["test_id"] == "ILR-LIS-001"
    assert len(result["sections"]) == 4


# ── section_to_content_payload schema ────────────────────────────────────


def test_section_to_content_payload_placeholder_shape():
    result = lc.parse_from_text(QUESTION_PAPER_MD, SCRIPT_ANSWERKEY_MD)
    s1 = result["sections"][0]
    payload = lc.section_to_content_payload(
        s1, test_id_uuid="test-uuid-abc", test_metadata=result["test_metadata"],
    )
    assert payload["source_type"] == "test_section"
    assert payload["test_id"] == "test-uuid-abc"
    assert payload["section_num"] == 1
    assert payload["audio_storage_path"] is None
    assert payload["audio_duration_seconds"] == 0
    assert payload["audio_size_bytes"] == 0
    assert payload["status"] == "draft"
    assert "ILR-LIS-001" in payload["title"]
    assert payload["transcript"] == s1["transcript_clean"]
    assert "raw_transcript" in payload["metadata"]
    assert "narrator_intro" in payload["metadata"]
    assert "context" in payload["metadata"]
    assert payload["metadata"]["source_format"] == "cambridge_ielts_markdown"



# ── Sprint 13.5.2 — structural context preservation ───────────────────────


def _qp_blocks_for_range(section_text: str, lo: int, hi: int) -> dict:
    return next(
        b for b in lc.parse_question_blocks(section_text)
        if b["q_range"] == (lo, hi)
    )


@pytest.mark.parametrize("body", [
    "{m}\n\n> Complete the notes.\n\n{b}",
    "> {m}\n> Complete the notes.\n\n{b}",
    "> Complete the notes.\n\n{m}\n\n{b}",
    "> Complete the notes.\n\n{b}{m}\n",
])
@pytest.mark.parametrize("marker", ["<!-- qtype: notes_completion -->", "[type: notes_completion]"])
def test_qtype_marker_picks_the_layout_and_never_reaches_the_learner(body, marker):
    bullets = "#### Birds\n\n- They eat **31** ________ in winter\n- Nest near **32** ________\n"
    [block] = lc.parse_question_blocks("### Questions 31-32\n\n" + body.format(m=marker, b=bullets))
    assert block["template_kind"] == "notes_completion"
    assert block["instruction"] == "Complete the notes."
    assert [q["q_num"] for q in block["questions"]] == [31, 32]
    assert "notes_completion" not in str([block["template"], block["questions"]])


def test_classify_instruction_returns_tuple_qtype_and_template_kind():
    """Sprint 13.5.2 — _classify_instruction now returns a (q_type,
    template_kind) tuple so the renderer can pick a fine-grained
    layout while grading keeps the coarse q_type semantics.
    """
    assert lc._classify_instruction("Complete the form below.") == (
        "dictation_gap_fill", "form_completion",
    )
    assert lc._classify_instruction("Complete the table below.") == (
        "dictation_gap_fill", "table_completion",
    )
    assert lc._classify_instruction("Complete the notes below.") == (
        "dictation_gap_fill", "notes_completion",
    )
    assert lc._classify_instruction("Complete the sentences below.") == (
        "dictation_gap_fill", "sentence_completion",
    )
    assert lc._classify_instruction("Complete the summary below.") == (
        "dictation_gap_fill", "summary_completion",
    )
    assert lc._classify_instruction("Choose the correct letter, A, B or C.") == (
        "mcq_3option", "mcq_3option",
    )
    assert lc._classify_instruction("Label the plan below.") == (
        "mcq_letter_label", "plan_label",
    )
    assert lc._classify_instruction("Answer the questions.") == (
        "dictation_short_answer", "short_answer",
    )
    assert lc._classify_instruction("Anything random.") == ("unknown", "unknown")


def test_form_template_preserves_labels_examples_and_numbered_gaps():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[1], 1, 6)
    assert block["template_kind"] == "form_completion"
    tmpl = block["template"]
    assert tmpl["heading"] == "RIVERSIDE COOKERY SCHOOL — ENROLMENT FORM"
    rows = tmpl["rows"]
    # Two example rows + six numbered rows = 8 total.
    labels = [r["label"] for r in rows]
    assert "Name" in labels
    assert "City" in labels
    assert "Cost (with early-bird discount)" in labels
    examples = [r for r in rows if "example" in r]
    assert any("Daniel Brennan" in r["example"] for r in examples)
    gaps = {r["q_num"] for r in rows if "q_num" in r}
    assert gaps == {1, 2, 3, 4, 5, 6}
    # The £-prefix row preserves the prefix so the renderer can echo it.
    cost_row = next(r for r in rows if r["label"].startswith("Cost"))
    assert cost_row.get("prefix") in ("£", "")


def test_table_template_extracts_headers_and_gap_cells():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[1], 7, 8)
    assert block["template_kind"] == "table_completion"
    tmpl = block["template"]
    assert tmpl["heading"] == "8-WEEK BEGINNER COURSE CONTENT"
    assert tmpl["headers"] == ["Week", "Topic"]
    rows = tmpl["rows"]
    # Knife skills row, then two rows with gap cells.
    assert ["Week 1", "Knife skills"] in rows
    gap_q_nums = []
    for r in rows:
        for c in r:
            if isinstance(c, dict) and "q_num" in c:
                gap_q_nums.append(c["q_num"])
    assert sorted(gap_q_nums) == [7, 8]


def test_table_template_separator_row_skipped():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[1], 7, 8)
    rows = block["template"]["rows"]
    # The `|---|---|` separator must NOT appear as a data row.
    assert all("---" not in c for r in rows for c in r if isinstance(c, str))


def test_table_template_captures_suffix_after_gap():
    """listening-parser-render A — a cell `9 …… protection` (gap + trailing
    unit) becomes {q_num, suffix}. Before this the gap regex required the gap at
    the END of the cell, so a suffix dropped the whole gap → no input rendered."""
    body = (
        "| Item | Detail |\n"
        "|---|---|\n"
        "| Optional service | 9 …………… protection |\n"
        "| Days to arrive | 10 …………… working days |\n"
    )
    tmpl = lc._extract_table_template(body, lambda n: 9 <= n <= 10)
    cells = {c["q_num"]: c for r in tmpl["rows"] for c in r if isinstance(c, dict)}
    assert cells[9]["suffix"] == "protection"
    assert cells[10]["suffix"] == "working days"


def test_table_template_end_of_cell_gap_has_no_suffix_key():
    """Back-compat: a plain end-of-cell gap stays exactly {q_num} (no suffix)."""
    body = "| A | B |\n|---|---|\n| Passport | 7 …………… |\n"
    tmpl = lc._extract_table_template(body, lambda n: n == 7)
    cell = next(c for r in tmpl["rows"] for c in r if isinstance(c, dict))
    assert cell == {"q_num": 7}


def test_notes_template_keeps_subheadings_as_group_headings():
    """listening-parser-render C — a non-bullet line (đề mục like 'Heuristics:')
    opens a NEW group with that heading instead of being dropped. Gaps land in
    the right group. The renderer already shows groups[].heading."""
    body = (
        "#### BEHAVIOURAL ECONOMICS\n"
        "Heuristics:\n"
        "- Mental shortcuts used when full evaluation is impossible.\n"
        "- Availability risk: the easiest choice may be most **31** ___________\n"
        "Framing effect:\n"
        "- Framing can shift preference by over **32** ___________\n"
    )
    tmpl = lc._extract_notes_template(body, lambda n: 31 <= n <= 32)
    headings = [g.get("heading") for g in tmpl["groups"]]
    assert "Heuristics:" in headings and "Framing effect:" in headings
    heur = next(g for g in tmpl["groups"] if g.get("heading") == "Heuristics:")
    assert any(it.get("q_num") == 31 for it in heur["items"])
    fram = next(g for g in tmpl["groups"] if g.get("heading") == "Framing effect:")
    assert any(it.get("q_num") == 32 for it in fram["items"])


def test_notes_template_no_subheadings_stays_single_headless_group():
    """Back-compat: a bullets-only notes block → one group with no heading key."""
    body = "#### TITLE\n- First point **5** ___________\n- Second **6** ___________\n"
    tmpl = lc._extract_notes_template(body, lambda n: 5 <= n <= 6)
    assert len(tmpl["groups"]) == 1
    assert "heading" not in tmpl["groups"][0]
    assert {it["q_num"] for it in tmpl["groups"][0]["items"]} == {5, 6}


def test_short_answer_template_is_empty_questions_carry_prompts():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[1], 9, 10)
    assert block["template_kind"] == "short_answer"
    assert block["template"] == {}
    prompts = {q["q_num"]: q["prompt"] for q in block["questions"]}
    assert "free of charge" in prompts[9]
    assert "maximum" in prompts[10]


def test_mcq_template_is_empty_options_live_on_questions():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[2], 11, 15)
    assert block["template_kind"] == "mcq_3option"
    assert block["template"] == {}
    q11 = next(q for q in block["questions"] if q["q_num"] == 11)
    assert [o["letter"] for o in q11["options"]] == ["A", "B", "C"]


def test_plan_label_template_is_empty_metadata_carries_context():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[2], 16, 20)
    assert block["template_kind"] == "plan_label"
    assert block["template"] == {}
    assert block["metadata"]["letter_options"] == list("ABCDEFGH")
    assert "Floor plan" in block["metadata"]["map_description"]


def test_sentence_template_captures_prefix_inline_gap_and_suffix():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[3], 27, 30)
    assert block["template_kind"] == "sentence_completion"
    sentences = block["template"]["sentences"]
    by_q = {s["q_num"]: s for s in sentences}
    assert set(by_q) == {27, 28, 29, 30}
    # Andy's canonical Cambridge format puts the gap inline within the
    # sentence body; the prefix is everything before the first `___`.
    assert "Before doing any research" in by_q[27]["prefix"]
    assert "application" in by_q[27]["suffix"]
    # Q28 suffix should mention "minutes".
    assert "minutes" in by_q[28]["suffix"]


def test_notes_template_collects_bullet_items_with_gap_metadata():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[4], 31, 34)
    assert block["template_kind"] == "notes_completion"
    tmpl = block["template"]
    assert tmpl["heading"] == "LECTURE — HISTORY OF PUBLIC LIGHTING"
    items = tmpl["groups"][0]["items"]
    by_q = {it["q_num"]: it for it in items if isinstance(it, dict) and "q_num" in it}
    assert set(by_q) == {31, 32, 33, 34}
    assert "First gas lights installed" in by_q[31]["prefix"]
    assert "Whale oil was used" in by_q[32]["prefix"]


def test_summary_template_tokenises_inline_gaps_into_qn_placeholders():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[4], 38, 40)
    assert block["template_kind"] == "summary_completion"
    paragraph = block["template"]["paragraph"]
    assert "{{Q38}}" in paragraph
    assert "{{Q39}}" in paragraph
    assert "{{Q40}}" in paragraph
    # The replacement leaves no stray `**38**` or trailing `____` runs.
    assert "**38**" not in paragraph
    assert "____" not in paragraph
    # The surrounding prose survives.
    assert "smart" in paragraph
    assert "sensors detect" in paragraph


def test_build_exercises_payload_carries_template_kind_and_template():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[1])
    keys = lc.parse_answer_keys(SCRIPT_ANSWERKEY_MD)
    exercises = lc.build_exercises(blocks, keys[1], section_num=1)
    # Block 1: form, Block 2: table, Block 3: short_answer.
    kinds = [e["payload"]["template_kind"] for e in exercises]
    assert kinds == ["form_completion", "table_completion", "short_answer"]
    form = exercises[0]["payload"]
    assert form["template"]["heading"].startswith("RIVERSIDE COOKERY SCHOOL")
    table = exercises[1]["payload"]
    assert table["template"]["headers"] == ["Week", "Topic"]
    # Short-answer has an empty template — payload should NOT carry a
    # `template` key (build_exercises only writes it when non-empty).
    assert "template" not in exercises[2]["payload"]


def test_build_exercises_section_4_template_kinds_match_layouts():
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[4])
    keys = lc.parse_answer_keys(SCRIPT_ANSWERKEY_MD)
    exercises = lc.build_exercises(blocks, keys[4], section_num=4)
    kinds = [e["payload"]["template_kind"] for e in exercises]
    assert kinds == [
        "notes_completion",
        "sentence_completion",
        "summary_completion",
    ]


def test_template_kind_unknown_when_instruction_unrecognised():
    fake_section_text = (
        "## SECTION 1\n\n"
        "### Questions 1-2\n\n"
        "> Random instruction that does not match any hint.\n\n"
        "**1.** Foo? ___________\n"
        "**2.** Bar? ___________\n"
    )
    blocks = lc.parse_question_blocks(fake_section_text)
    assert blocks[0]["q_type"] == "unknown"
    assert blocks[0]["template_kind"] == "unknown"
    assert blocks[0]["template"] == {}


def test_form_template_skips_example_rows_from_gap_set():
    """Example rows must NEVER appear in the gap set even if their
    bullets sit between two numbered rows. Sprint 13.5.2 regression
    guard against the "_Daniel Brennan (Example)_" leaking as Q-number.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[1], 1, 6)
    rows = block["template"]["rows"]
    examples = [r for r in rows if "example" in r]
    assert len(examples) == 2
    for ex in examples:
        assert "q_num" not in ex


def test_table_template_empty_when_no_table_present():
    """When a `complete the table` instruction is paired with no
    markdown table (parser tolerance), the template returns empty
    headers/rows rather than crashing.
    """
    fake_section_text = (
        "## SECTION 1\n\n"
        "### Questions 7-8\n\n"
        "> Complete the table below.\n\n"
        "(table missing)\n"
    )
    blocks = lc.parse_question_blocks(fake_section_text)
    block = next(b for b in blocks if b["q_range"] == (7, 8))
    assert block["template_kind"] == "table_completion"
    assert block["template"] == {"heading": "", "headers": [], "rows": []}


# ── Sprint 13.5.3 — sentence/summary gap-detection hotfix ─────────────────


def test_sentence_completion_three_underscore_gap_detected():
    """Andy's Cambridge format uses `___` (3 underscores) inline. Pre-13.5.3
    the parser required `**N.** … **N** ___` and silently dropped every
    sentence question. Pin the relaxed shape against a short underscore run.
    """
    body = (
        "## SECTION 3\n\n"
        "### Questions 27-30\n\n"
        "> Complete the sentences below.\n\n"
        "**27.** The team meets ___ each Friday.\n"
    )
    blocks = lc.parse_question_blocks(body)
    block = blocks[0]
    assert block["template_kind"] == "sentence_completion"
    assert [q["q_num"] for q in block["questions"]] == [27]
    sents = block["template"]["sentences"]
    assert sents[0]["q_num"] == 27
    assert "The team meets" in sents[0]["prefix"]
    assert "each Friday" in sents[0]["suffix"]


def test_sentence_completion_variable_length_underscore_gap_detected():
    """Both `___` (3) and `_______` (7) and `___________` (11+) match the
    relaxed `_{3,}` quantifier.
    """
    body = (
        "## SECTION 3\n\n"
        "### Questions 27-30\n\n"
        "> Complete the sentences below.\n\n"
        "**27.** Three underscores ___ here.\n"
        "**28.** Seven underscores _______ here.\n"
        "**29.** Long underscores ___________ here.\n"
        "**30.** Trailing underscores at end _______.\n"
    )
    blocks = lc.parse_question_blocks(body)
    nums = [q["q_num"] for q in blocks[0]["questions"]]
    assert nums == [27, 28, 29, 30]
    sents = {s["q_num"]: s for s in blocks[0]["template"]["sentences"]}
    assert set(sents) == {27, 28, 29, 30}
    # Q30: suffix is empty when the gap is at end of sentence.
    assert sents[30]["suffix"] == ""


def test_sentence_completion_first_gap_wins_when_line_has_multiple():
    """If a line accidentally contains two underscore runs, the first
    one anchors the split.
    """
    body = (
        "## SECTION 3\n\n"
        "### Questions 27-27\n\n"
        "> Complete the sentences below.\n\n"
        "**27.** A ___ B ___ C.\n"
    )
    blocks = lc.parse_question_blocks(body)
    sents = blocks[0]["template"]["sentences"]
    assert sents[0]["prefix"].startswith("A")
    # The non-greedy regex picks the first gap; the rest of the line
    # becomes the suffix.
    assert "B" in sents[0]["suffix"] or "C" in sents[0]["suffix"]


def test_s3_q27_30_extracted_from_real_fixture():
    """S3 Q27-30 (sentence completion) must be in both the questions
    list AND the template.sentences[] list. Pre-13.5.3 they were absent
    from both.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[3], 27, 30)
    assert [q["q_num"] for q in block["questions"]] == [27, 28, 29, 30]
    sents = block["template"]["sentences"]
    assert {s["q_num"] for s in sents} == {27, 28, 29, 30}


def test_s4_q35_37_extracted_from_real_fixture():
    """S4 Q35-37 (sentence completion) — same regression."""
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[4], 35, 37)
    assert [q["q_num"] for q in block["questions"]] == [35, 36, 37]
    sents = block["template"]["sentences"]
    assert {s["q_num"] for s in sents} == {35, 36, 37}


def test_s3_total_question_count_is_ten():
    """S3 = 6 MCQ + 4 sentence-completion = 10. Pre-13.5.3 the parser
    returned 6 because Q27-30 silently vanished.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[3])
    total = sum(len(b["questions"]) for b in blocks)
    assert total == 10


def test_s4_total_question_count_is_ten():
    """S4 = 4 notes + 3 sentence-completion + 3 summary = 10."""
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[4])
    total = sum(len(b["questions"]) for b in blocks)
    assert total == 10


def test_full_pilot_fixture_yields_exactly_40_questions():
    """End-to-end regression guard — Andy's pilot must always parse to
    40 questions across 4 sections.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    per_section = []
    for sn in (1, 2, 3, 4):
        blocks = lc.parse_question_blocks(sections[sn])
        per_section.append(sum(len(b["questions"]) for b in blocks))
    assert per_section == [10, 10, 10, 10]


def test_notes_completion_still_extracts_q31_to_q34_regression():
    """Sprint 13.5.3 must NOT regress the Sprint 13.5.2 notes path —
    Q31-34 still match the `**N** ___` inline shape, not the new
    `**N.** … ___` shape.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[4], 31, 34)
    assert block["template_kind"] == "notes_completion"
    assert [q["q_num"] for q in block["questions"]] == [31, 32, 33, 34]


def test_summary_completion_still_tokenises_q38_to_q40_regression():
    """Summary paragraph extractor (uses `\\*\\*N\\*\\* _+` shape) must
    still emit `{{Q38}}` / `{{Q39}}` / `{{Q40}}` placeholders.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[4], 38, 40)
    paragraph = block["template"]["paragraph"]
    assert "{{Q38}}" in paragraph
    assert "{{Q39}}" in paragraph
    assert "{{Q40}}" in paragraph


def test_gap_fill_extracts_sentence_inline_variant_for_questions_list():
    """Sprint 13.5.3 — `_extract_gap_fill` gains a new branch so the
    questions[] list (not just template.sentences[]) picks up the
    sentence-completion shape. This is what the grader + UI iterates.
    """
    body = (
        "**27.** Some prose ___ tail.\n"
        "**28.** Another ___ here.\n"
    )
    in_range = lambda n: 27 <= n <= 30   # noqa: E731
    qs = lc._extract_gap_fill(body, in_range)
    assert [q["q_num"] for q in qs] == [27, 28]
    assert qs[0]["variant"] == "sentence_inline"
    # The prompt preserves the full sentence so legacy consumers see
    # context (the grader uses answer_key match; this is a UX hedge).
    assert "Some prose" in qs[0]["prompt"]


def test_sentence_completion_blocks_do_not_collide_with_short_answer():
    """A short-answer block (`Answer the questions`) and a sentence
    block (`Complete the sentences`) in adjacent ranges should each
    yield their own block, not merge — q_type differs (short_answer
    vs gap_fill) and template_kind differs.
    """
    body = (
        "## SECTION 1\n\n"
        "### Questions 9-10\n\n"
        "> Answer the questions below.\n\n"
        "**9.** What is provided free of charge? ___________\n"
        "**10.** How many students per class? ___________\n\n"
        "### Questions 27-28\n\n"
        "> Complete the sentences below.\n\n"
        "**27.** The team meets ___ each Friday.\n"
        "**28.** Each session lasts _______ minutes.\n"
    )
    blocks = lc.parse_question_blocks(body)
    by_range = {b["q_range"]: b for b in blocks}
    assert by_range[(9, 10)]["template_kind"] == "short_answer"
    assert by_range[(9, 10)]["q_type"] == "dictation_short_answer"
    assert by_range[(27, 28)]["template_kind"] == "sentence_completion"
    assert by_range[(27, 28)]["q_type"] == "dictation_gap_fill"


def test_sentence_inline_re_does_not_match_form_bullet_lines():
    """Form bullets (`- City: **1** ___`) must not slip into the
    sentence regex. They are anchored differently (leading bullet,
    bold inline number AFTER colon-label) and have their own extractor.
    """
    body = "- City: **1** ___________\n- Postcode: **2** ___________\n"
    matches = list(lc._SENTENCE_INLINE_RE.finditer(body))
    assert matches == []


def test_sentence_inline_re_does_not_match_short_answer_lines():
    """Short-answer prompts end with `___________` but begin without
    a sentence (`**9.** What is …?` has a `?` before the gap). We
    accept the cross-over because they share the `**N.**` anchor —
    the dispatcher routes by q_type (short_answer vs gap_fill)
    BEFORE the template extractor runs, so the regex never sees
    short-answer bodies.
    """
    # Defensive: the regex itself would match `**9.** What is …? ___`
    # in isolation. The guarantee lives at the dispatcher level
    # (_classify_instruction → short_answer → _extract_short_answer
    # branch, never _extract_sentence_template). Pin that fact.
    short_body = (
        "## SECTION 1\n\n"
        "### Questions 9-10\n\n"
        "> Answer the questions below.\n\n"
        "**9.** What is provided? ___________\n"
    )
    blocks = lc.parse_question_blocks(short_body)
    block = blocks[0]
    assert block["template_kind"] == "short_answer"
    # Template extractor returns {} for short_answer.
    assert block["template"] == {}


def test_build_exercises_section_3_carries_mcq_then_sentence_completion():
    """Sprint 13.5.3 end-to-end through build_exercises: S3 emits two
    exercises with distinct template_kinds (mcq_3option then
    sentence_completion), each carrying the correct question count.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    blocks = lc.parse_question_blocks(sections[3])
    keys = lc.parse_answer_keys(SCRIPT_ANSWERKEY_MD)
    exercises = lc.build_exercises(blocks, keys[3], section_num=3)
    kinds = [e["payload"]["template_kind"] for e in exercises]
    counts = [len(e["payload"]["questions"]) for e in exercises]
    assert kinds == ["mcq_3option", "sentence_completion"]
    assert counts == [6, 4]


# ── Sprint 13.5.5 — parser cleanup (narrator intro / bullets / summary) ───


def test_narrator_intro_strips_pause_delivery_cue():
    """`[pause:30s]` is an audio-pipeline marker, not student copy."""
    script = (
        "### SECTION 1 (S1)\n\n"
        "**Audio intro (narrator):**\n\n"
        "> First, you have some time. [pause:30s] Now listen carefully.\n"
    )
    intro = lc.parse_narrator_intro(script)
    assert "[pause:30s]" not in intro
    # Surrounding prose intact + the marker leaves no double-space scar.
    assert "First, you have some time." in intro
    assert "Now listen carefully" in intro
    assert "  " not in intro


def test_narrator_intro_strips_multiple_audio_markers():
    """Several markers on the same line all get cleaned."""
    script = (
        "### SECTION 1 (S1)\n\n"
        "**Audio intro (narrator):**\n\n"
        "> [emotion:polite] You will hear a phone call. [pause:60s] "
        "[stress:carefully] Now listen carefully.\n"
    )
    intro = lc.parse_narrator_intro(script)
    for marker in ("[emotion:polite]", "[pause:60s]", "[stress:carefully]"):
        assert marker not in intro
    assert "You will hear a phone call" in intro


def test_narrator_intro_strips_self_closing_flag_cues():
    """`[breath]`, `[chuckle]`, etc. (flag cues, no colon payload) also strip."""
    script = (
        "### SECTION 2 (S2)\n\n"
        "**Audio intro (narrator):**\n\n"
        "> [breath] Welcome to the centre. [chuckle] We will tour now.\n"
    )
    intro = lc.parse_narrator_intro(script)
    assert "[breath]" not in intro
    assert "[chuckle]" not in intro
    assert "Welcome to the centre" in intro


def test_narrator_intro_returns_empty_string_when_section_has_none():
    """No audio-intro heading → empty string (existing contract preserved)."""
    intro = lc.parse_narrator_intro("### SECTION 4 (S4)\n\nNo intro here.\n")
    assert intro == ""


def test_transcript_still_preserves_raw_audio_markers():
    """Regression guard — Sprint 13.5.5 cleans intros, NOT transcripts.
    The raw transcript is the audio pipeline's source of truth and must
    still carry every cue.
    """
    sections = lc.split_script_sections(SCRIPT_ANSWERKEY_MD)
    raw = lc.extract_transcript(sections[1])
    assert "**[F-BrE-30s-professional]**" in raw


def test_notes_strips_double_bullet_unicode_marker():
    """Andy's source sometimes has `- • text` (markdown dash + Unicode
    bullet). The notes template extractor must drop the Unicode bullet.
    """
    body = (
        "### Questions 31-32\n\n"
        "> Complete the notes below.\n\n"
        "#### LECTURE NOTES\n\n"
        "- • Travellers used torches.\n"
        "- • Main risk was high rate of **31** ___________\n"
        "- • Whale oil came in early **32** ___________\n"
    )
    blocks = lc.parse_question_blocks(body)
    items = blocks[0]["template"]["groups"][0]["items"]
    # No item's prefix/text should start with the Unicode bullet glyph.
    for it in items:
        text = it.get("text") or it.get("prefix") or ""
        assert not text.startswith("•"), f"bullet not stripped from: {text!r}"
        assert not text.startswith("·")


def test_notes_strips_multiple_unicode_bullet_variants():
    """The cleanup covers •, ·, ●, ○, ◦, ∙ — whichever variant Andy's
    Word→Markdown conversion left behind.
    """
    body = (
        "### Questions 31-31\n\n"
        "> Complete the notes below.\n\n"
        "- ● Round filled bullet.\n"
        "- ○ Round hollow bullet.\n"
        "- ◦ Small hollow bullet.\n"
        "- · Middle dot.\n"
        "- ∙ Bullet operator.\n"
    )
    blocks = lc.parse_question_blocks(body)
    items = blocks[0]["template"]["groups"][0]["items"]
    for it in items:
        text = it.get("text") or it.get("prefix") or ""
        first_char = text[:1]
        assert first_char not in {"•", "·", "●", "○", "◦", "∙"}, (
            f"unstripped Unicode bullet at: {text!r}"
        )


def test_notes_preserves_text_when_no_double_bullet():
    """Single-bullet notes (the common case) are untouched — the cleanup
    is precisely a leading-bullet strip, not a content rewrite.
    """
    body = (
        "### Questions 31-31\n\n"
        "> Complete the notes below.\n\n"
        "- Pre-lighting era was dark.\n"
        "- Main risk after dark was high rate of **31** ___________\n"
    )
    blocks = lc.parse_question_blocks(body)
    items = blocks[0]["template"]["groups"][0]["items"]
    assert items[0] == {"text": "Pre-lighting era was dark."}
    # The gap item has the correct prefix without any bullet residue.
    gap = next(it for it in items if isinstance(it, dict) and it.get("q_num"))
    assert gap["prefix"] == "Main risk after dark was high rate of"


def test_summary_paragraph_stops_at_horizontal_rule():
    """Andy's markdown ends with a `---` separator followed by
    END OF QUESTION PAPER + test_id + format-version footer. Q40 must
    not include any of that.
    """
    body = (
        "### Questions 38-40\n\n"
        "> Complete the summary below.\n\n"
        "Modern LED lighting uses up to **38** ___________ less energy. "
        "Sensors detect **39** ___________ events. Cities favour systems "
        "that minimise environmental **40** ___________.\n"
        "\n"
        "---\n"
        "\n"
        "**END OF QUESTION PAPER**\n"
        "\n"
        "_Test ID: ILR-LIS-001_\n"
        "_Format version: v1.1 (mass-production ready)_\n"
    )
    blocks = lc.parse_question_blocks(body)
    paragraph = blocks[0]["template"]["paragraph"]
    assert "END OF QUESTION PAPER" not in paragraph
    assert "Test ID:" not in paragraph
    assert "Format version" not in paragraph
    # The summary itself is still complete.
    assert "{{Q38}}" in paragraph and "{{Q39}}" in paragraph and "{{Q40}}" in paragraph


def test_summary_paragraph_stops_at_first_horizontal_rule_only():
    """If multiple `---` appear in the body (unlikely but possible), the
    first one is the boundary so subsequent ones aren't part of the
    summary either.
    """
    body = (
        "### Questions 38-40\n\n"
        "> Complete the summary below.\n\n"
        "First sentence with **38** ___________ gap.\n"
        "\n"
        "---\n"
        "\n"
        "This text must NOT appear in Q40 context.\n"
        "\n"
        "---\n"
        "\n"
        "Footer line.\n"
    )
    blocks = lc.parse_question_blocks(body)
    paragraph = blocks[0]["template"]["paragraph"]
    assert "{{Q38}}" in paragraph
    assert "must NOT appear" not in paragraph
    assert "Footer line" not in paragraph


def test_summary_paragraph_handles_body_with_no_horizontal_rule():
    """Bodies without a `---` separator (the original synthetic fixture
    shape) still work — no regression on the no-footer path.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[4], 38, 40)
    paragraph = block["template"]["paragraph"]
    # All three placeholders still present.
    for token in ("{{Q38}}", "{{Q39}}", "{{Q40}}"):
        assert token in paragraph


def test_summary_paragraph_collapses_internal_whitespace():
    """Joining lines + stripping markers leaves no double-spaces or
    stray `**N**` runs.
    """
    body = (
        "### Questions 38-40\n\n"
        "> Complete the summary below.\n\n"
        "Line one with **38** ___________ gap.\n"
        "Line two with **39** ___________ and more.\n"
        "Line three with **40** ___________.\n"
    )
    blocks = lc.parse_question_blocks(body)
    paragraph = blocks[0]["template"]["paragraph"]
    assert "  " not in paragraph
    assert "**38**" not in paragraph and "____" not in paragraph


def test_full_pilot_fixture_still_yields_40_questions_after_cleanup():
    """End-to-end regression — Sprint 13.5.5 parser cleanups must not
    drop any of the 40 questions.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    counts = []
    for sn in (1, 2, 3, 4):
        blocks = lc.parse_question_blocks(sections[sn])
        counts.append(sum(len(b["questions"]) for b in blocks))
    assert counts == [10, 10, 10, 10]


def test_pilot_section_4_notes_have_no_double_bullets_after_cleanup():
    """The synthetic fixture uses single-bullet notes (`- text`) so
    items[0..*] never carry the Unicode bullet. Pin that the cleanup
    is a no-op on clean inputs.
    """
    sections = lc.split_qp_sections(QUESTION_PAPER_MD)
    block = _qp_blocks_for_range(sections[4], 31, 34)
    items = block["template"]["groups"][0]["items"]
    for it in items:
        text = it.get("text") or it.get("prefix") or ""
        assert not text.startswith(("•", "·", "●", "○", "◦", "∙"))


def test_narrator_intro_only_strips_markers_from_real_pilot_fixture():
    """Pilot fixture S1 has a single `[pause:30s]` in the intro. The
    Sprint 13.5.5 strip must remove it from the parsed intro but the
    raw script body still carries it for audio-production needs.
    """
    sections = lc.split_script_sections(SCRIPT_ANSWERKEY_MD)
    intro = lc.parse_narrator_intro(sections[1])
    assert "[pause:30s]" not in intro
    # Raw script body untouched.
    assert "[pause:30s]" in sections[1]


# ── Lesson L02 — singular `### Question N` headings + het MCQ block (fix L02) ──

_LESSON_L02_SECTION = (
    "## SECTION 3\n"
    "*Group project planning tutorial*\n"
    "\n"
    "### Questions 1-2\n"
    "> Complete the form below. Write **NO MORE THAN TWO WORDS** for each answer.\n"
    "\n"
    "**1.**  The group project will focus on classroom __________.\n"
    "**2.**  The fieldwork visit is scheduled for Tuesday at __________.\n"
    "\n"
    "### Questions 3-4\n"
    "> Choose the correct letter, **A**, **B** or **C**.\n"
    "\n"
    "**3.**  According to Priya, what proportion of teachers prefer interviews?\n"
    "    - A Around 50%\n"
    "    - B About 80%\n"
    "    - C Roughly 40%\n"
    "\n"
    "**4.**  Tom's surname is __________.\n"
    "\n"
    "### Question 5\n"
    "> Choose the correct letter, **A**, **B** or **C**.\n"
    "\n"
    "**5.**  According to Priya, extracurricular activities are:\n"
    "    - A an optional addition\n"
    "    - B central to development\n"
    "    - C less important\n"
    "\n"
    "### Question 6\n"
    "> Answer the question below. Write **ONE WORD**.\n"
    "\n"
    "**6.**  The students focus their analysis on __________. *(ONE WORD)*\n"
)


def test_l02_singular_question_heading_parses_all_six():
    """A lesson authors one heading per item ("### Question 5"). The singular
    heading must produce a block (was: only "### Questions N-M" ranges matched,
    so Q5/Q6 silently dropped → 4 of 6 on web)."""
    blocks = lc.parse_question_blocks(_LESSON_L02_SECTION)
    q_nums = sorted(q["q_num"] for b in blocks for q in b["questions"])
    assert q_nums == [1, 2, 3, 4, 5, 6]          # all six, none dropped
    by_range = {b["q_range"]: b for b in blocks}
    assert (5, 5) in by_range and (6, 6) in by_range   # singular → lo == hi


def test_l02_het_mcq_block_q4_falls_back_to_short_answer():
    """Q3-4 share ONE "Choose the correct letter" heading (no `> **Questions**`
    sub-marker). Q3 is MCQ; Q4 ("Tom's surname is ___") has no A/B/C options →
    must be typed short-answer, not an empty MCQ. Scoped to the MCQ branch."""
    blocks = lc.parse_question_blocks(_LESSON_L02_SECTION)
    by_num = {q["q_num"]: q for b in blocks for q in b["questions"]}
    assert by_num[3]["q_type"] == "mcq_3option" and len(by_num[3]["options"]) == 3
    assert by_num[4]["q_type"] == "dictation_short_answer"
    assert not by_num[4].get("options")
    assert "_" not in by_num[4]["prompt"]          # trailing gap underscores stripped
    # The option-leak is gone: Q4 must NOT inherit Q5's A/B/C options.
    assert by_num[5]["q_type"] == "mcq_3option" and len(by_num[5]["options"]) == 3


def test_find_orphan_question_headings_flags_unparseable_heading():
    """W-0 — a `### Question(s) …` heading the strict parser can't read is an
    orphan (items under it would vanish). Well-formed range/singular = no orphan."""
    assert lc.find_orphan_question_headings(_LESSON_L02_SECTION) == []
    bad = "### Questions 5 and 6\n> Choose the correct letter.\n**5.** x\n**6.** y\n"
    orphans = lc.find_orphan_question_headings(bad)
    assert orphans == ["### Questions 5 and 6"]


# ── L05 lesson render bug — sentence-style notes + footer leak ──────────────
#
# Lessons author one heading per item; a "Complete the note" block whose item
# is a full sentence (`**N.** prefix ___ suffix`) used to fall through the notes
# template extractor (which only matched `**N** ___`) to a raw {text} item, so
# the player showed a literal "___" with no input. Mirrors L05 Q3/Q6 exactly.

_L05_NOTE_SENTENCE_BLOCK = (
    "### Question 3\n"
    "> Complete the note below. Write **TWO WORDS** for the answer.\n\n"
    "**3.**  The current scholarly term for the central wooden object "
    "is the __________. *(TWO WORDS)*\n"
)

_L05_CLASSIC_NOTE_BLOCK = (
    "### Questions 1-2\n"
    "> Complete the notes below. Write **ONE WORD** for each answer.\n\n"
    "**Lecture notes**\n\n"
    "- The framework comes from Professor **1** __________\n"
    "- Continuous tradition dates from **2** __________\n"
)

_L05_FOOTER_BLOCK = (
    "### Question 6\n"
    "> Complete the note below. Write **ONE WORD** for the answer.\n\n"
    "**6.**  The identity was forged during the __________ years. *(ONE WORD)*\n\n"
    "---\n"
    "_Test ID: ILR-LIS-LSN-L05_\n\n"
    "## End of Lesson\n"
    "*Đáp án + giải chi tiết: xem* `Answer_Keys_Full/ILR-LIS-LSN-L05_Solution.md`\n"
)


def test_p1_notes_template_maps_sentence_style_item_to_gap():
    """L05 Q3 shape: `**N.** prefix ___ suffix` in a notes_completion block →
    template item must carry q_num/prefix/suffix (renders an input), not raw
    {text} (which rendered a literal '___')."""
    blk = lc.parse_question_blocks(_L05_NOTE_SENTENCE_BLOCK)[0]
    assert blk["template_kind"] == "notes_completion"
    items = blk["template"]["groups"][0]["items"]
    assert len(items) == 1
    it = items[0]
    assert it.get("q_num") == 3, f"expected mapped gap, got raw {it!r}"
    assert "text" not in it
    assert it["prefix"].endswith("is the")
    assert "TWO WORDS" in it["suffix"]
    # The questions list already mapped it (via _extract_gap_fill) — unchanged.
    assert any(q["q_num"] == 3 for q in blk["questions"])


def test_p1_notes_template_classic_number_then_blank_still_maps():
    """Regression: the original `**N** ___` notes shape must still map."""
    blk = lc.parse_question_blocks(_L05_CLASSIC_NOTE_BLOCK)[0]
    items = blk["template"]["groups"][0]["items"]
    mapped = {it["q_num"] for it in items if "q_num" in it}
    assert mapped == {1, 2}


def test_p1_sentence_completion_still_maps_no_regression():
    """Q5 shape (sentence_completion) keeps mapping its inline gap."""
    block = (
        "### Question 5\n"
        "> Complete the sentence below. Write **ONE WORD** for the answer.\n\n"
        "**5.**  Although important, the dance rituals are __________ the "
        "principal reason visitors attend. *(ONE WORD)*\n"
    )
    blk = lc.parse_question_blocks(block)[0]
    assert blk["template_kind"] == "sentence_completion"
    assert blk["template"]["sentences"][0]["q_num"] == 5


def test_p2_lesson_footer_not_slurped_into_last_block():
    """The `## End of Lesson` + Solution.md footer must be cut before block
    splitting, so it never leaks into the final question's template (the
    Solution path must not reach the student)."""
    blocks = lc.parse_question_blocks(_L05_FOOTER_BLOCK)
    assert len(blocks) == 1
    items = blocks[0]["template"]["groups"][0]["items"]
    flat = " ".join(it.get("text", "") + it.get("suffix", "") for it in items)
    assert "Solution" not in flat
    assert "Đáp án" not in flat
    # Q6 itself still maps to an input.
    assert any(it.get("q_num") == 6 for it in items)


def test_p2_footer_cut_is_noop_for_fulltest_end_of_paper():
    """Full tests use `**END OF QUESTION PAPER**`, not `## End of Lesson` — the
    lesson footer cut must not touch them (no regression to the full-test path)."""
    text = (
        "### Questions 1-1\n> Answer the question.\n\n**1.** What year? ___\n\n"
        "**END OF QUESTION PAPER**\n"
    )
    out = lc._LESSON_FOOTER_RE.split(text, maxsplit=1)
    assert len(out) == 1  # nothing cut


def test_segment_fixture_matches_extractor_output():
    """Parser half of the parser↔renderer contract.

    A Cambridge table cell is not limited to one gap at its start ("Good for
    people who are especially keen on 1 …………", "Set lunch costs 9 ………… per
    person. Portions probably of 10 ………… size"), and a form line can carry text
    after its gap. Both now come out as segment lists.

    The same fixture is rendered by frontend/tests/listening-test-player.test.mjs.
    If the extractor's shape drifts, this test fails; if the renderer stops
    understanding that shape, the JS one does. Neither can drift alone.
    """
    fixture = json.loads(
        (Path(__file__).resolve().parents[2] / "frontend" / "tests" / "fixtures"
         / "listening-segment-templates.json").read_text(encoding="utf-8")
    )
    lo, hi = fixture["q_range"]
    in_range = lambda n: lo <= n <= hi  # noqa: E731

    assert lc._extract_table_template(
        fixture["table"]["markdown"], in_range) == fixture["table"]["template"]
    assert lc._extract_form_template(
        fixture["form"]["markdown"], in_range) == fixture["form"]["template"]


def test_table_cell_gap_needs_a_real_blank_run():
    """Unanchoring the cell-gap pattern must not turn prose into a gap.

    The pattern used to be anchored at the start of the cell, which made a
    stray "..." harmless. Now that a gap may appear anywhere in the cell, an
    ordinary three-dot ellipsis has to stay text or "step 4 ... then" would
    silently become question 4.
    """
    body = "| A | B |\n|---|---|\n| step 4 ... then stop | plain |\n"
    tmpl = lc._extract_table_template(body, lambda n: 1 <= n <= 10)
    assert tmpl["rows"] == [["step 4 ... then stop", "plain"]]


def test_form_label_does_not_leak_bold_markers():
    """"- **Nationality:** **1** …" splits on the FIRST colon, stranding the
    bold markers on both sides. Unstripped they are shown to the student."""
    tmpl = lc._extract_form_template(
        "- **Nationality:** **1** …………\n", lambda n: n == 1)
    row = tmpl["rows"][0]
    assert row["label"] == "Nationality"
    assert row["q_num"] == 1
    assert row["prefix"] == ""
