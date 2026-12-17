import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  collectVocabLookupTerms,
  grammarKnowledgeHref,
  normalizeReadingReview,
  readingEvidenceMatchesTarget,
  readingKnowledgeHref,
  readingReviewBackTarget,
  readingReviewAnswerStatus,
  readingReviewMatchesFilter,
  readingReviewNextActions,
  readingReviewParams,
  readingReviewPrompt,
  readingReviewSkillRows,
  readingReviewTimeSummary,
  readingReviewTotals,
  readingSkillPracticeHref,
  splitReviewProse,
} from '../lib/reading-review-model.mjs';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROOT = path.dirname(FRONTEND);
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');
const CLIENT = read('frontend/app/(reading-review)/reading/review/reading-review-workspace.tsx');
const LISTENING_CLIENT = read('frontend/app/(authed-listening-review)/listening/review/listening-review-workspace.tsx');
const LAYOUT = read('frontend/app/(reading-review)/layout.tsx');
const WEB_PANEL = read('frontend/components/web-explanation-panel.tsx');
const NEXT_CSS = read('frontend/public/css/reading-review-next.css');
const WEB_PANEL_CSS = read('frontend/public/css/web-explanation-panel.css');
const WRITE_FLOW = read('frontend/tooling/write-flows/reading-review-microcheck.mjs');

function payload(overrides = {}) {
  return {
    attempt_id: 'attempt-1',
    status: 'submitted',
    test_id: 'RD-1',
    title: 'Reading 1',
    score: 1,
    max_score: 2,
    band_estimate: 5,
    skill_breakdown: { inference: { correct: 0, total: 1 }, detail: { correct: 1, total: 1 } },
    passages: [
      { passage_order: 2, title: 'Two', body_markdown: 'Second' },
      { passage_order: 1, title: 'One', body_markdown: 'First', translation_vi: 'Một' },
    ],
    review: [
      { q_num: 2, passage_order: 2, correct: false, user_answer: 'B', expected: 'C' },
      { q_num: 1, passage_order: 1, correct: true, user_answer: 'A', expected: 'A' },
    ],
    ...overrides,
  };
}

describe('native Reading review model', () => {
  test('keeps Cam19 ellipsis evidence in one clause', () => {
    assert.deepEqual(splitReviewProse('greater... than before; need to ensure... benefit. Next idea'),
      ['greater... than before', 'need to ensure... benefit', 'Next idea']);
  });
  test('labels actual Y/N/NG rows separately while retaining frozen grades and other skills', () => {
    const breakdown = { writer_view_TFNG: { correct: 2, total: 3 }, detail: { correct: 1, total: 1 } };
    const review = [
      { skill_tag: 'writer_view_TFNG', question_type: 'true_false_not_given', correct: true },
      { skill_tag: 'writer_view_TFNG', question_type: 'yes_no_not_given', correct: true },
      { skill_tag: 'writer_view_TFNG', question_type: 'yes_no_not_given', correct: false },
    ];
    const before = JSON.stringify({ breakdown, review });
    const rows = readingReviewSkillRows(breakdown, {}, review);
    assert.deepEqual(rows.find(row => row.key === 'writer_view_YNNG'), { key: 'writer_view_YNNG', label: 'writer_view_YNNG', correct: 1, total: 2, percent: 50 });
    assert.equal(rows.reduce((sum, row) => sum + row.correct, 0), 3);
    assert.equal(JSON.stringify({ breakdown, review }), before);
  });
  test('labels blank responses without overriding the canonical grade or mutating historical rows', () => {
    for (const [row, expected] of [
      [{ correct: false, user_answer: '' }, 'blank'],
      [{ correct: false, user_answer: '  ' }, 'blank'],
      [{ correct: false, user_answer: 'B' }, 'incorrect'],
      [{ correct: false, user_answer: '0' }, 'incorrect'],
      [{ correct: true, user_answer: '' }, 'correct'],
      [{ correct: true, user_answer: 'A' }, 'correct'],
    ]) {
      const before = JSON.stringify(row);
      assert.equal(readingReviewAnswerStatus(row), expected);
      assert.equal(JSON.stringify(row), before);
    }
  });
  test('filters and totals blank apart from incorrect while "wrong" keeps both (FR-013)', () => {
    const review = [
      { q_num: 1, correct: false, user_answer: ' ' },
      { q_num: 2, correct: false, user_answer: 'B' },
      { q_num: 3, correct: true, user_answer: '' },
      { q_num: 4, correct: true, user_answer: 'A' },
    ];
    const before = JSON.stringify(review);
    const shown = (filter) => review.filter((item) => readingReviewMatchesFilter(item, filter)).map((item) => item.q_num);
    assert.deepEqual(shown('wrong'), [1, 2]);
    assert.deepEqual(shown('blank'), [1]);
    assert.deepEqual(shown('correct'), [3, 4]);
    assert.deepEqual(shown('all'), [1, 2, 3, 4]);
    assert.deepEqual(readingReviewTotals(review), { incorrect: 1, blank: 1, correct: 2 });
    assert.deepEqual(readingReviewTotals(undefined), { incorrect: 0, blank: 0, correct: 0 });
    assert.equal(JSON.stringify(review), before);
  });
  test('parses attempt/admin identities and allowlists the back origin', () => {
    assert.deepEqual(readingReviewParams('?attempt_id=a%2F1&anon=cap&from=mini'), {
      attemptId: 'a/1', adminTestId: null, anonId: 'cap', from: 'mini', sittingId: null, classItem: null,
    });
    assert.deepEqual(readingReviewParams('?admin_test_id=RD-1&anon=must-not-win&from=mock&sitting=s%2F1'), {
      attemptId: null, adminTestId: 'RD-1', anonId: null, from: 'mock', sittingId: 's/1', classItem: null,
    });
    assert.deepEqual(readingReviewParams('?attempt_id=a1&from=my-class&class_item=ci-2'), {
      attemptId: 'a1', adminTestId: null, anonId: null, from: 'my-class', sittingId: null, classItem: 'ci-2',
    });
    assert.deepEqual(readingReviewBackTarget(readingReviewParams('?from=https://evil.test')), {
      href: '/reading/test', label: '← Thư viện',
    });
    assert.equal(readingReviewBackTarget(readingReviewParams('?from=mock&sitting=s%2F1')).href, '/tests/mock/result?sitting=s%2F1');
    assert.deepEqual(readingReviewBackTarget(readingReviewParams('?from=my-class')), {
      href: '/course/assigned', label: '← Lớp học của tôi',
    });
    assert.deepEqual(readingReviewBackTarget(readingReviewParams('?from=admin')), {
      href: '/admin/classes', label: '← Quản lý lớp',
    });
  });

  test('exposes standalone retry only for self-practice-eligible reviews and preserves full vs mini origin', () => {
    const publicPaper = normalizeReadingReview(payload({ test_id: 'RD-1', self_practice_eligible: true }));
    assert.deepEqual(
      readingReviewNextActions(publicPaper, readingReviewParams('?attempt_id=a1&from=full')),
      {
        retry: {
          href: '/core-player/launch?surface=reading_exam&test_id=RD-1&from=full',
          label: 'Làm lại bài này',
          note: 'Lượt mới không xoá lượt này; câu trả lời cũ không điền sẵn.',
        },
        back: { href: '/reading/test', label: 'Về danh sách đề' },
      },
    );
    assert.equal(
      readingReviewNextActions(publicPaper, readingReviewParams('?attempt_id=a1&from=mini'))?.retry?.href,
      '/core-player/launch?surface=reading_exam&test_id=RD-1&from=mini',
    );
    // D-017 Medium #2: mini-test opened from Reading history (without ?from=) preserves mini origin,
    // while explicit ?from=full / ?from=mini overrides stay respected.
    const miniPaper = normalizeReadingReview(payload({ test_id: 'RD-MINI', test_type: 'mini', self_practice_eligible: true }));
    assert.equal(
      readingReviewNextActions(miniPaper, readingReviewParams('?attempt_id=a1'))?.retry?.href,
      '/core-player/launch?surface=reading_exam&test_id=RD-MINI&from=mini',
    );
    assert.equal(
      readingReviewNextActions(miniPaper, null)?.retry?.href,
      '/core-player/launch?surface=reading_exam&test_id=RD-MINI&from=mini',
    );
    assert.equal(
      readingReviewNextActions(miniPaper, readingReviewParams('?attempt_id=a1&from=full'))?.retry?.href,
      '/core-player/launch?surface=reading_exam&test_id=RD-MINI&from=full',
    );

    // Private class paper (or missing eligibility flag) hides retry regardless of ?from=.
    const privateClassPaper = normalizeReadingReview(payload({ test_id: 'RD-PRIV', self_practice_eligible: false }));
    assert.deepEqual(
      readingReviewNextActions(privateClassPaper, readingReviewParams('?attempt_id=a1&from=my-class')),
      { retry: null, back: { href: '/course/assigned', label: 'Về Lớp học của tôi' } },
    );
    assert.equal(
      readingReviewNextActions(privateClassPaper, readingReviewParams('?attempt_id=a1&from=full'))?.retry,
      null,
    );
    // Even if the underlying paper is public, class, mock, admin, or anon reviews never leak a standalone retry.
    assert.equal(readingReviewNextActions(publicPaper, readingReviewParams('?attempt_id=a1&from=my-class'))?.retry, null);
    assert.equal(readingReviewNextActions(publicPaper, readingReviewParams('?attempt_id=a1&from=mock&sitting=s1'))?.retry, null);
    assert.equal(readingReviewNextActions(publicPaper, readingReviewParams('?attempt_id=a1&anon=cap'))?.retry, null);
  });

  test('normalizes canonical answer-key truth and sorts it deterministically', () => {
    const out = normalizeReadingReview(payload());
    assert.deepEqual(out.passages.map((row) => row.passage_order), [1, 2]);
    assert.deepEqual(out.review.map((row) => row.q_num), [1, 2]);
    assert.equal(out.score, 1);
    assert.deepEqual(readingReviewSkillRows(out.skillBreakdown, { inference: 'Suy luận', detail: 'Chi tiết' }).map((row) => row.label), ['Suy luận', 'Chi tiết']);
  });

  test('fails closed on malformed or contradictory answer-key payloads', () => {
    assert.throws(() => normalizeReadingReview(null), /invalid-reading-review/);
    assert.throws(() => normalizeReadingReview(payload({ score: 3 })), /invalid-reading-review-score/);
    assert.throws(() => normalizeReadingReview(payload({ status: 'in_progress' })), /invalid-reading-review-status/);
    assert.throws(() => normalizeReadingReview(payload({ review: [
      { q_num: 1, passage_order: 1, correct: true },
      { q_num: 1, passage_order: 2, correct: false },
    ] })), /invalid-reading-review-item/);
  });

  test('preserves historical orphan grading rows in one truthful fallback passage', () => {
    const out = normalizeReadingReview(payload({ review: [
      { q_num: 1, passage_order: 99, correct: true },
      { q_num: 2, passage_order: null, correct: false },
    ] }));
    const orphan = out.passages.find((row) => row.orphaned === true);
    assert.ok(orphan);
    assert.equal(orphan.title, 'Câu chưa gắn Passage');
    assert.deepEqual(out.review.map((row) => row.passage_order), [orphan.passage_order, orphan.passage_order]);
  });

  test('admin preview permits honest null score but keeps the real key', () => {
    const out = normalizeReadingReview(payload({ preview: true, attempt_id: null, score: null, band_estimate: null, time_limit_minutes: 60 }));
    assert.equal(out.preview, true);
    assert.equal(out.score, null);
    assert.equal(out.review[0].expected, 'A');
    assert.equal(out.timeLimitMinutes, null);
    assert.equal(readingReviewTimeSummary(out), null);
  });

  test('formats wall-clock review time and weakest passage suggestion across all 7 RD-REVIEW-TIME-1 cases', () => {
    const base = {
      time_spent_seconds: 3120,
      time_limit_minutes: 60,
      by_part: { p1: { correct: 11, total: 13 }, p2: { correct: 9, total: 13 }, p3: { correct: 7, total: 14 } },
    };
    assert.deepEqual(
      readingReviewTimeSummary(normalizeReadingReview(payload(base))),
      {
        label: 'Từ lúc bắt đầu đến lúc nộp',
        durationText: '52 / 60 phút',
        lineText: 'Từ lúc bắt đầu đến lúc nộp: 52 / 60 phút',
        suggestionText: 'Gợi ý: Passage 3 có tỉ lệ đúng thấp nhất (7/14 câu, 50%).',
      },
    );
    const mini = readingReviewTimeSummary(normalizeReadingReview(payload({
      test_type: 'mini',
      time_spent_seconds: 900,
      time_limit_minutes: 20,
      by_part: { p1: { correct: 8, total: 10 }, p2: { correct: 5, total: 10 } },
    })));
    assert.equal(mini?.lineText, 'Từ lúc bắt đầu đến lúc nộp: 15 / 20 phút');
    assert.equal(mini?.suggestionText, 'Gợi ý: Passage 2 có tỉ lệ đúng thấp nhất (5/10 câu, 50%).');

    // Mock sitting (by backend sitting_id or URL ?from=mock), zero/null/<30s, legacy missing field: all hidden.
    assert.equal(readingReviewTimeSummary(normalizeReadingReview(payload({ ...base, sitting_id: 'sit-1' }))), null);
    assert.equal(readingReviewTimeSummary(normalizeReadingReview(payload(base)), readingReviewParams('?attempt_id=a1&from=mock&sitting=s1')), null);
    assert.equal(readingReviewTimeSummary(normalizeReadingReview(payload({ ...base, time_spent_seconds: 0 }))), null);
    assert.equal(readingReviewTimeSummary(normalizeReadingReview(payload({ ...base, time_spent_seconds: 29 }))), null);
    assert.equal(readingReviewTimeSummary(normalizeReadingReview(payload({ ...base, time_spent_seconds: null }))), null);
    assert.equal(readingReviewTimeSummary(normalizeReadingReview(payload({ ...base, time_limit_minutes: 0 }))), null);
    assert.equal(readingReviewTimeSummary(normalizeReadingReview(payload({ by_part: base.by_part }))), null);

    // Elapsed rounded minutes > time_limit_minutes renders "≥ N phút" without exposing X.
    assert.equal(
      readingReviewTimeSummary(normalizeReadingReview(payload({ ...base, time_spent_seconds: 3780, time_limit_minutes: 60 })))?.lineText,
      'Từ lúc bắt đầu đến lúc nộp: ≥ 60 phút',
    );

    // Exact tie picks the earlier passage (Passage 1 before Passage 2).
    assert.equal(
      readingReviewTimeSummary(normalizeReadingReview(payload({
        ...base,
        by_part: { p3: { correct: 8, total: 10 }, p2: { correct: 6, total: 10 }, p1: { correct: 6, total: 10 } },
      })))?.suggestionText,
      'Gợi ý: Passage 1 có tỉ lệ đúng thấp nhất (6/10 câu, 60%).',
    );
  });

  test('shows template gaps as answer blanks in direct and restored review prompts', () => {
    const item = { prompt: '(see summary above)', solution: { question_text: 'a name called {{13}}' } };
    assert.equal(readingReviewPrompt(item), 'a name called ____');
    assert.equal(readingReviewPrompt({ prompt: 'The {{ 13 }} label follows {{14}}.' }), 'The ____ label follows ____.');
    assert.equal(item.solution.question_text, 'a name called {{13}}');
    assert.equal(readingReviewPrompt({ prompt: 'A direct stem', solution: { question_text: '{{13}}' } }), 'A direct stem');
  });

  test('restores completion prompts and grammar deep links safely', () => {
    assert.equal(readingReviewPrompt({ prompt: '(see summary above)', solution: { question_text: '“gravity”' } }), 'gravity');
    assert.equal(grammarKnowledgeHref({ type: 'grammar', category: 'articles', slug: 'a-an', anchor: 'rules' }), '/grammar/articles/a-an#rules');
    assert.equal(grammarKnowledgeHref({ type: 'skill', slug: 'scan' }), null);
  });

  test('rejects evidence when the learner navigates away from its originating passage', () => {
    const target = { questionNumber: 7, passageOrder: 1 };
    const selection = {
      kind: 'reading_text',
      locator: { kind: 'reading_text', passage_order: 1, selected_text: 'source evidence' },
    };
    assert.equal(readingEvidenceMatchesTarget(target, 1, selection), true);
    assert.equal(readingEvidenceMatchesTarget(target, 2, {
      ...selection,
      locator: { ...selection.locator, passage_order: 2 },
    }), false);
    assert.equal(readingEvidenceMatchesTarget(target, 1, {
      ...selection,
      locator: { ...selection.locator, passage_order: 2 },
    }), false);
  });
});

describe('native Reading review route contract', () => {
  test('owns the canonical route without requiring auth for capability links', () => {
    assert.match(LAYOUT, /authGated=\{false\}/);
    assert.match(LAYOUT, /chrome="none"/);
    assert.match(CLIENT, /X-Reading-Anon/);
    assert.match(CLIENT, /noRedirect: true/);
  });

  test('keeps answer-key gates server-owned and renders both canonical endpoints', () => {
    assert.match(CLIENT, /\/api\/reading\/test\/attempts\/\$\{encodeURIComponent\(params\.attemptId!\)\}\/review/);
    assert.match(CLIENT, /\/admin\/reading\/content\/tests\/\$\{encodeURIComponent\(params\.adminTestId\)\}\/preview/);
    assert.match(CLIENT, /code === 409/);
    assert.match(CLIENT, /code === 401 \|\| code === 403/);
  });

  test('aborts stale loads and clears private state before each owner-bound request', () => {
    assert.match(CLIENT, /const controller = new AbortController\(\)/);
    assert.match(CLIENT, /setSnapshot\(null\);[\s\S]{0,260}setPhase\('loading'\)/);
    assert.match(CLIENT, /requestRef\.current !== requestId \|\| controller\.signal\.aborted/);
    assert.match(CLIENT, /return \(\) => controller\.abort\(\)/);
    assert.match(CLIENT, /snapshot && snapshot\.ownerKey === ownerKey \? snapshot\.data : null/);
    assert.match(CLIENT, /\[ownerKey, params, status, user\?\.id\]/);
    assert.match(CLIENT, /normalized\.attemptId !== params\.attemptId/);
  });

  test('preserves review affordances rather than shipping a score-only port', () => {
    for (const signal of [
      'Bài dịch', 'Đến đoạn này trong bài đọc', 'Phân tích đáp án nhiễu',
      'microcheck-answers', 'AverFeedback.mountSurvey', 'AverFeedback.attachCardFlag',
      'adminTestId', 'XEM TRƯỚC',
    ]) assert.ok(CLIENT.includes(signal), signal);
    assert.match(CLIENT, /microcheckEnabled=\{!preview && !anonId\}/);
    assert.match(CLIENT, /document\.body\.dataset\.textSize = 'medium'/);
    assert.match(CLIENT, /Micro-check không ghi tiến độ trong chế độ xem trước/);
    assert.match(CLIENT, /function LegacySteps/);
    assert.match(CLIENT, /ref\.title[\s\S]{0,100}String\(ref\.title\)/);
    assert.match(CLIENT, /Câu \$\{item\.q_num\}.*xem trước/);
    assert.match(CLIENT, /!webExplanation \? <>[\s\S]{0,240}<SolutionSection label="Các bước ra đáp án"/);
    assert.match(CLIENT, /webExplanation && expanded \? <WebExplanationPanel/);
    assert.match(WEB_PANEL, /Tìm bằng chứng, thử lại, rồi mới mở lời giải/);
    assert.match(WEB_PANEL, /Bôi chọn trong bài đọc/);
    assert.match(WEB_PANEL, /evidence_selection/);
    assert.match(CLIENT, /onMouseUp=\{captureSelection\}/);
    assert.match(CLIENT, /selected_text: selectedText/);
    assert.match(CLIENT, /setEvidenceTarget\(null\);[\s\S]{0,100}setCurrentPart\(item\.passage_order\)/);
    assert.match(CLIENT, /readingEvidenceMatchesTarget\(target, currentPart, selection\)/);
    assert.match(WEB_PANEL, /Mở lời giải đầy đủ/);
    assert.match(WEB_PANEL, /correctionRequired \? <>/);
    assert.match(WEB_PANEL, /ĐỐI CHIẾU NHANH/);
    assert.doesNotMatch(WEB_PANEL, /candidate_skill_codes/);
    assert.match(WEB_PANEL, /Mốc nghe lại/);
    assert.match(WEB_PANEL, /readableTimestamp/);
    assert.match(LISTENING_CLIENT, /getCurrentTime\?\(\)/);
    assert.match(LISTENING_CLIENT, /onReplayAudio=\{onLocate\}/);
    assert.match(LAYOUT, /web-explanation-panel\.css/);
  });

  test('starts with incorrect answers and reveals a filtered card from the palette', () => {
    // Old tree unchanged; the new tree (LEARNERCORE-0063 FR-105) opens on ?only=wrong.
    assert.match(CLIENT, /setFilter\(normalized\.preview \? 'all'\s*: v2 \? \(onlyWrongFromSearch\(window\.location\.search\) \? 'wrong' : 'all'\)\s*: \(firstWrong \? 'wrong' : 'all'\)\)/);
    assert.match(CLIENT, /review\.find\(\(item: any\) => readingReviewMatchesFilter\(item, 'wrong'\)\)/);
    assert.match(CLIENT, /allCurrentItems\.filter\(\(item: any\) => readingReviewMatchesFilter\(item, filter\)\)/);
    assert.match(CLIENT, /if \(filter !== 'all' && !readingReviewMatchesFilter\(item, filter\)\) setFilter\('all'\)/);
    assert.doesNotMatch(CLIENT, /filter === 'wrong' \? !item\.correct/);
    assert.match(CLIENT, /Tự tìm bằng chứng/);
    assert.match(CLIENT, /Phân tích bẫy/);
  });

  test('activates both native micro-check parity flows on an identified attempt', () => {
    assert.match(WRITE_FLOW, /route: `\/reading\/review\?attempt_id=\$\{ATTEMPT\}`/);
    assert.doesNotMatch(WRITE_FLOW, /nextPending/);
    assert.match(WRITE_FLOW, /attempt_id: ATTEMPT[\s\S]{0,120}status: 'submitted'/);
    assert.match(CLIENT, /data-mc/);
    assert.match(CLIENT, /data-letter=\{letter\}/);
    assert.match(CLIENT, /if \(answer \|\| !enabled\) return/);
  });

  test('ships a theme-safe correction desk with visible progress and accessible targets', () => {
    assert.match(CLIENT, /BÀN CHỮA BÀI/);
    assert.match(CLIENT, /selected=\{currentQuestion === item\.q_num\}/);
    assert.match(WEB_PANEL, /className="wex-progress"/);
    assert.match(WEB_PANEL, /aria-current=\{stage === index \? 'step'/);
    assert.match(NEXT_CSS, /--exam-surface-page:\s*var\(--av-surface-page\)/);
    assert.match(NEXT_CSS, /\.rr-nav-q\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/s);
    assert.match(NEXT_CSS, /@media \(prefers-reduced-motion: reduce\)/);
    assert.doesNotMatch(NEXT_CSS, /#[0-9a-fA-F]{3,8}\b|(?:color|background(?:-color)?):\s*(?:white|black)\b/);
    assert.doesNotMatch(WEB_PANEL_CSS, /#[0-9a-fA-F]{3,8}\b|(?:color|background(?:-color)?):\s*(?:white|black)\b/);
  });

  test('resolves skill, curated vocab, and grammar knowledge chips without emitting dead links', () => {
    assert.equal(readingKnowledgeHref({ type: 'grammar', category: 'clauses', slug: 'relative', anchor: 'clauses.intro' }), '/grammar/clauses/relative#clauses.intro');
    assert.equal(readingKnowledgeHref({ type: 'skill', slug: 'scanning' }), '/reading/skill?skill=scanning');
    assert.equal(readingKnowledgeHref({ type: 'skill', slug: 'writer_view_YNNG' }), '/reading/skill?skill=writer_view_TFNG');
    assert.equal(readingKnowledgeHref({ type: 'skill', slug: 'scan' }), null);
    assert.equal(readingKnowledgeHref({ type: 'skill', slug: '../evil' }), null);
    assert.equal(readingKnowledgeHref({ type: 'vocab', slug: 'prefer-x-to-y', unit_slug: 'prefer-x-to-y', title: 'Prefer X to Y' }), '/vocabulary/learn/prefer-x-to-y');
    assert.equal(readingKnowledgeHref({ type: 'vocab', slug: 'evil', unit_slug: '../admin' }), null);
    assert.equal(readingKnowledgeHref({ type: 'vocab', slug: 'mitigate', title: 'Mitigate' }, { vocabUnits: { mitigate: 'mitigate-vs-alleviate' } }), '/vocabulary/learn/mitigate-vs-alleviate');
    assert.equal(readingKnowledgeHref({ type: 'vocab', slug: 'obscure-word', title: 'Obscure Word' }, { vocabUnits: { mitigate: 'mitigate-vs-alleviate' } }), null);
    assert.equal(readingSkillPracticeHref('scanning'), '/reading/skill?skill=scanning');
    assert.equal(readingSkillPracticeHref('writer_view_YNNG'), '/reading/skill?skill=writer_view_TFNG');
    assert.equal(readingSkillPracticeHref('unknown_future_skill'), '/reading/skill');

    const exact160 = 'a'.repeat(160);
    const terms = collectVocabLookupTerms([
      {
        stepper: {
          steps: [{ kp_refs: [{ type: 'vocab', slug: 'mitigate', title: 'Mitigate' }, { type: 'vocab', slug: 'direct', unit_slug: 'direct-unit' }, { type: 'vocab', slug: 'exact-160', title: exact160 }, { type: 'vocab', slug: 'too-long', title: 'x'.repeat(161) }, { type: 'skill', slug: 'scanning' }] }],
          distractors: [{ kp_refs: [{ type: 'vocab', slug: 'carbon-footprint' }, { type: 'vocab', slug: 'mitigate', title: 'mitigate' }] }],
        },
      },
    ]);
    assert.deepEqual(terms, ['Mitigate', exact160, 'carbon footprint']);
  });
});
