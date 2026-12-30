import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  listeningBandLabel,
  listeningReviewAnswerState,
  listeningReviewBackTarget,
  listeningReviewMatchesFilter,
  listeningReviewParams,
  listeningReviewSection,
  listeningReviewTotals,
  listeningReviewWrongScopeCopy,
  listeningSkillsToPractise,
  listeningTranscriptParagraphs,
  normalizeListeningReview,
} from '../lib/listening-review-model.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');
const CLIENT = read('app', '(authed-listening-review)', 'listening', 'review', 'listening-review-workspace.tsx');
const LAYOUT = read('app', '(authed-listening-review)', 'layout.tsx');
const PAGE = read('app', '(authed-listening-review)', 'listening', 'review', 'page.tsx');
const REVIEW_CONTEXT = read('components', 'review-attempt-context.tsx');
const NEXT_CSS = read('public', 'css', 'listening-review-next.css');
const LEGACY_HTML = read('tests', 'fixtures', 'legacy-html-retired', 'pages', 'listening-review.html');
// LEGACYJS-0075 W5c/K-52f: listening-review.js & listening-test-player.js
// retired; Next owns /listening/review and /listening/test/session.
const MOCK = read('app', '(authed-mock-result)', 'tests', 'mock', 'result', 'mock-result-behavior.tsx');
const WEB_PANEL = read('components', 'web-explanation-panel.tsx');
const WEB_PANEL_CSS = read('public', 'css', 'web-explanation-panel.css');

const fixture = (overrides = {}) => ({
  attempt_id: 'attempt-1',
  test_id: 'LISTENING-1',
  title: 'Listening test',
  status: 'submitted',
  score: 1,
  max_score: 2,
  band_estimate: 4.5,
  band_conversion: [{ band: 4 }, { band: 5 }],
  audio_url: 'https://cdn.test/audio.mp3',
  audio_duration: 120,
  sections: [
    { section_num: 1, theme: 'Booking', transcript: '**Daniel:** Hello there.\n\n**Helen:** Welcome.' },
  ],
  review: [
    { q_num: 1, correct: false, user_answer: 'A', expected: 'B', transcript_anchor: 1,
      audio_window: { start: 10, end: 14, section: 'Section 1' }, solution: { skills: 'K2, K4' } },
    { q_num: 2, correct: true, user_answer: 'C', expected: 'C', solution: {} },
  ],
  ...overrides,
});

describe('Listening review native model', () => {
  // QA staging payloads from 2026-11-16, with audio_url removed at capture.
  for (const id of ['0d14596d', '6561780c', '26cf78cc']) {
    test(`opens report-only fixture ${id} with neutral persisted null grades`, () => {
      const raw = JSON.parse(read('tests', 'fixtures', `listening-review-report-only-${id}.json`));
      const before = structuredClone(raw);
      const data = normalizeListeningReview(raw);
      assert.equal('audio_url' in raw, false);
      assert.equal(data.score, null);
      assert.equal(listeningBandLabel(data), 'Không quy đổi band');
      assert.equal(data.review.length, raw.review.length);
      for (const item of data.review) {
        assert.equal(item.correct, null);
        assert.equal(item.self_check, false);
        assert.equal(listeningReviewAnswerState(item), 'self_check');
        for (const filter of ['wrong', 'blank', 'correct']) {
          assert.equal(listeningReviewMatchesFilter(item, filter), false);
        }
        assert.equal(listeningReviewMatchesFilter(item, 'all'), true);
      }
      assert.deepEqual(listeningReviewTotals(data.review), { incorrect: 0, unanswered: 0, correct: 0 });
      assert.deepEqual(listeningSkillsToPractise(data.review), []);
      assert.deepEqual(raw, before);
    });
  }

  test('keeps scored outcomes authoritative alongside neutral report-only items', () => {
    const raw = fixture();
    raw.review.push({ q_num: 3, correct: null, state: 'unscored', user_answer: 'A', solution: { skills: 'K8' } });
    raw.review.push({ q_num: 4, correct: null, state: 'blank', user_answer: '', solution: { skills: 'K8' } });
    const data = normalizeListeningReview(raw);
    assert.deepEqual(data.review.map(listeningReviewAnswerState), ['incorrect', 'correct', 'self_check', 'self_check']);
    assert.deepEqual(listeningReviewTotals(data.review), { incorrect: 1, unanswered: 0, correct: 1 });
    assert.deepEqual(data.review.filter(item => listeningReviewMatchesFilter(item, 'wrong')).map(item => item.q_num), [1]);
    assert.equal(listeningSkillsToPractise(data.review).some(skill => skill.code === 'K8'), false);
    assert.equal(data.score, 1);
    assert.equal(data.maxScore, 2);
  });

  test('requires explicit null and an allowed state for an ungraded item', () => {
    for (const item of [
      { q_num: 1, correct: null, state: 'correct' },
      { q_num: 1, correct: null, state: 'incorrect' },
      { q_num: 1, correct: null },
      { q_num: 1, state: 'unscored' },
      { q_num: 1, state: 'blank' },
      { correct: null, state: 'unscored' },
      { q_num: 1, correct: 'false', state: 'unscored' },
    ]) {
      assert.throws(() => normalizeListeningReview(fixture({ review: [item] })), /invalid-listening-review-item/);
    }
  });

  test('opens submitted practice with a null aggregate score and preserves its question results', () => {
    const raw = fixture({ score: null, max_score: 10, score_mode: 'scored' });
    const before = structuredClone(raw);
    const data = normalizeListeningReview(raw);
    assert.equal(data.preview, false);
    assert.equal(data.score, null);
    assert.equal(data.maxScore, 10);
    assert.equal(data.scoreMode, 'scored');
    assert.equal(data.review[0].correct, false);
    assert.equal(data.review[0].user_answer, 'A');
    assert.equal(data.review[0].expected, 'B');
    assert.deepEqual(data.review[0].solution, raw.review[0].solution);
    assert.equal(data.sections[0].transcript, raw.sections[0].transcript);
    assert.equal(listeningBandLabel(data), 'Không quy đổi band');
    // A historical band or conversion table cannot imply a band without a score.
    assert.equal(listeningBandLabel(normalizeListeningReview({ ...raw, max_score: 40 })), 'Chưa đủ band');
    assert.deepEqual(raw, before);
  });

  test('still rejects invalid scores, denominators and malformed scoreless reviews', () => {
    for (const overrides of [
      { score: -1 }, { score: 11 }, { score: undefined }, { score: 'invalid' },
      { score: NaN }, { score: Infinity },
      { max_score: undefined }, { max_score: null }, { max_score: -1 },
    ]) {
      assert.throws(() => normalizeListeningReview(fixture({ score: null, max_score: 10, ...overrides })), /score/);
    }
    assert.throws(() => normalizeListeningReview(fixture({ score: null, status: 'in_progress' })), /status/);
    assert.throws(() => normalizeListeningReview(fixture({ score: null, sections: [null] })), /section/);
    assert.throws(() => normalizeListeningReview(fixture({ score: null, review: [{ q_num: 1, correct: null }] })), /item/);
  });

  test('keeps self-check neutral and outside scored filters, totals, weak skills and band estimates', () => {
    const item = { q_num: 1, self_check: true, correct: null, user_answer: 'student words',
      expected: 'reference', alternatives: ['another reference'], solution: { why_correct: 'Lời giải tiếng Việt.', skills: 'K2' } };
    const data = normalizeListeningReview(fixture({ score: 0, max_score: 0, band_estimate: null, review: [item] }));
    assert.equal(data.review[0].correct, null);
    assert.equal(data.review[0].self_check, true);
    assert.equal(data.review[0].expected, 'reference');
    assert.equal(listeningReviewAnswerState(data.review[0]), 'self_check');
    for (const filter of ['wrong', 'blank', 'correct']) assert.equal(listeningReviewMatchesFilter(item, filter), false);
    assert.equal(listeningReviewMatchesFilter(item, 'all'), true);
    assert.deepEqual(listeningReviewTotals(data.review), { incorrect: 0, unanswered: 0, correct: 0 });
    assert.deepEqual(listeningSkillsToPractise(data.review), []);
    assert.equal(listeningBandLabel(data), 'Không chấm điểm');
    assert.throws(() => normalizeListeningReview(fixture({ review: [{ ...item, self_check: false }] })), /item/);
    assert.throws(() => normalizeListeningReview(fixture({ review: [{ ...item, correct: false }] })), /item/);
  });
  test('distinguishes empty responses without overriding canonical positive grades or numeric zero', () => {
    assert.equal(listeningReviewAnswerState({ correct: false, user_answer: null }), 'unanswered');
    assert.equal(listeningReviewAnswerState({ correct: false, user_answer: ' \n ' }), 'unanswered');
    assert.equal(listeningReviewAnswerState({ correct: false, user_answer: 0 }), 'incorrect');
    assert.equal(listeningReviewAnswerState({ correct: false, user_answer: ' B ' }), 'incorrect');
    assert.equal(listeningReviewAnswerState({ correct: true, user_answer: '' }), 'correct');
  });
  test('filters and totals unanswered apart from incorrect while "wrong" keeps both (FR-013)', () => {
    const review = [
      { q_num: 1, correct: false, user_answer: null },
      { q_num: 2, correct: false, user_answer: 0 },
      { q_num: 3, correct: true, user_answer: '' },
      { q_num: 4, correct: true, user_answer: 'C' },
    ];
    const before = JSON.stringify(review);
    const shown = (filter) => review.filter((item) => listeningReviewMatchesFilter(item, filter)).map((item) => item.q_num);
    assert.deepEqual(shown('wrong'), [1, 2]);
    assert.deepEqual(shown('blank'), [1]);
    assert.deepEqual(shown('correct'), [3, 4]);
    assert.deepEqual(shown('all'), [1, 2, 3, 4]);
    assert.deepEqual(listeningReviewTotals(review), { incorrect: 1, unanswered: 1, correct: 2 });
    assert.deepEqual(listeningReviewTotals(undefined), { incorrect: 0, unanswered: 0, correct: 0 });
    assert.equal(JSON.stringify(review), before);
  });
  test('parses only allowlisted origins and requires a sitting to return to mock', () => {
    assert.deepEqual(listeningReviewParams('?attempt_id=a&from=practice'), {
      attemptId: 'a', adminTestId: null, from: 'practice', sittingId: null, classItem: null,
    });
    assert.deepEqual(listeningReviewParams('?attempt_id=a&from=my-class&class_item=ci-1'), {
      attemptId: 'a', adminTestId: null, from: 'my-class', sittingId: null, classItem: 'ci-1',
    });
    const hostile = listeningReviewParams('?attempt_id=a&from=https://evil.test&sitting=x');
    assert.equal(hostile.from, 'full');
    assert.deepEqual(listeningReviewBackTarget(hostile), { href: '/listening/tests', label: '← Bài thi Listening' });
    assert.equal(listeningReviewBackTarget(listeningReviewParams('?attempt_id=a&from=mock&sitting=s%2F1')).href, '/tests/mock/result?sitting=s%2F1');
    assert.deepEqual(listeningReviewBackTarget(listeningReviewParams('?attempt_id=a&from=my-class')), {
      href: '/course/assigned', label: '← Lớp học của tôi',
    });
    assert.deepEqual(listeningReviewBackTarget(listeningReviewParams('?attempt_id=a&from=admin')), {
      href: '/admin/classes', label: '← Quản lý lớp',
    });
  });

  test('fails closed on unsubmitted, duplicate, malformed or dishonest scored payloads', () => {
    assert.throws(() => normalizeListeningReview(fixture({ status: 'in_progress' })), /status/);
    assert.throws(() => normalizeListeningReview(fixture({ review: [
      { q_num: 1, correct: true }, { q_num: 1, correct: false },
    ] })), /item/);
    assert.throws(() => normalizeListeningReview(fixture({ score: 3 })), /score/);
    assert.throws(() => normalizeListeningReview(fixture({ sections: [{ section_num: 0 }] })), /section/);
  });

  test('keeps preview scoreless and rejects invalid audio windows without inventing seconds', () => {
    const data = normalizeListeningReview(fixture({
      preview: true, attempt_id: null, score: null, band_estimate: null,
      review: [{ q_num: 1, correct: false, audio_window: { start: 20, end: 10, section: 'Section 1' } }],
    }));
    assert.equal(data.preview, true);
    assert.equal(data.score, null);
    assert.equal(data.review[0].audio_window, null);
  });

  test('keeps a missing transcript anchor absent instead of coercing null to paragraph zero', () => {
    const data = normalizeListeningReview(fixture({
      review: [{ q_num: 1, correct: false, transcript_anchor: null }],
    }));
    assert.equal(data.review[0].transcript_anchor, null);
  });

  test('a score the band table converts is never labelled below the lowest band', () => {
    const table = [{ raw_min: 39, raw_max: 40, band: 9 }, { raw_min: 4, raw_max: 5, band: 2.5 }];
    const label = (score) => listeningBandLabel({ score, maxScore: 40, scoreMode: 'scored', bandEstimate: null, bandConversion: table });
    assert.equal(label(35), 'Không quy đổi band');
    assert.equal(label(4), 'Không quy đổi band');
    assert.equal(label(3), 'Dưới band 2.5');
    // A paper imported without a band table, sat in a raw-score exam.
    assert.equal(listeningBandLabel({ score: 20, maxScore: 40, scoreMode: 'scored', bandEstimate: null, bandConversion: [] }), 'Không quy đổi band');
  });

  test('derives band floor, transcript labels, weak skills and section anchors deterministically', () => {
    const data = normalizeListeningReview(fixture({ band_estimate: null, max_score: 40 }));
    assert.equal(listeningBandLabel(data), 'Dưới band 4.0');
    assert.deepEqual(listeningTranscriptParagraphs(data.sections[0].transcript), [
      { speaker: 'Daniel', text: 'Hello there.' }, { speaker: 'Helen', text: 'Welcome.' },
    ]);
    assert.deepEqual(listeningSkillsToPractise(data.review, { K2: 'Paraphrase', K4: 'Correction' }), [
      { code: 'K2', count: 1, label: 'Paraphrase' }, { code: 'K4', count: 1, label: 'Correction' },
    ]);
    assert.equal(listeningReviewSection(data.review[0]), 1);
  });
});

describe('Listening review native controller contract', () => {
  test('loads owner/admin submitted review through abortable no-redirect reads', () => {
    assert.match(CLIENT, /\/api\/listening\/tests\/attempts\/\$\{encodeURIComponent\(params\.attemptId!\)\}\/review/);
    assert.match(CLIENT, /\/admin\/listening\/tests\/\$\{encodeURIComponent\(params\.adminTestId\)\}\/preview/);
    assert.match(CLIENT, /noRedirect:\s*true,\s*signal:\s*controller\.signal/);
    assert.match(CLIENT, /requestRef\.current !== requestId \|\| controller\.signal\.aborted/);
    assert.match(CLIENT, /normalized\.attemptId !== params\.attemptId/);
  });

  test('binds snapshots to account identity and clears before auth redirects/reloads', () => {
    assert.match(CLIENT, /:user:\$\{user\?\.id \|\| 'none'\}/);
    assert.match(CLIENT, /snapshot\.ownerKey === ownerKey/);
    assert.match(CLIENT, /setSnapshot\(null\)[\s\S]{0,120}window\.location\.replace\('\/login'\)/);
  });

  test('preserves neutral preview and friendly 403/409/404 states', () => {
    assert.match(CLIENT, /normalized\.preview \? 'all'/);
    assert.match(CLIENT, /!data\.preview \? <div className="lr-summary"/);
    assert.match(CLIENT, /code === 409[\s\S]{0,100}chưa nộp/);
    assert.match(CLIENT, /code === 403[\s\S]{0,140}chờ duyệt/);
    assert.match(CLIENT, /code === 404/);
    assert.match(CLIENT, /Không tải được chữa bài\. Vui lòng thử lại\./);
    assert.doesNotMatch(CLIENT, /Không tải được chữa bài\. \$\{messageOf/);
  });

  test('defaults to wrong answers, but palette jumps reveal filtered cards', () => {
    // Old tree unchanged; the new tree (LEARNERCORE-0063 FR-105) opens on ?only=wrong.
    assert.match(CLIENT, /setFilter\(normalized\.preview \? 'all'\s*: v2 \? \(onlyWrongFromSearch\(window\.location\.search\) \? 'wrong' : 'all'\)\s*: \(wrong \? 'wrong' : 'all'\)\)/);
    assert.match(CLIENT, /review\.filter\(\(item: any\) => listeningReviewMatchesFilter\(item, 'wrong'\)\)\.length/);
    assert.match(CLIENT, /if \(filter !== 'all' && !listeningReviewMatchesFilter\(item, filter\)\) setFilter\('all'\)/);
    assert.match(CLIENT, /\.filter\(\(item: any\) => listeningReviewMatchesFilter\(item, filter\)\)/);
    assert.doesNotMatch(CLIENT, /filter === 'wrong' \? !item\.correct/);
    assert.match(CLIENT, /Nghe đoạn/);
    assert.match(CLIENT, /Transcript và tín hiệu/);
    assert.match(CLIENT, /Paraphrase và bẫy/);
  });

  test('real audio window drives bounded replay with an explicit continuous alternative', () => {
    assert.match(CLIENT, /setAttribute\('segment-start', String\(win\.start\)\)/);
    assert.match(CLIENT, /setAttribute\('segment-end', String\(win\.end\)\)/);
    assert.match(CLIENT, /if \(continuously\)/);
    assert.match(CLIENT, /removeAttribute\('segment-start'\)/);
    assert.match(CLIENT, /removeAttribute\('segment-end'\)/);
    assert.match(CLIENT, /seekTo\?\.\(win\.start\)/);
    assert.match(CLIENT, /Nghe tiếp từ/);
    assert.match(CLIENT, /setActiveAnchor\(item\.transcript_anchor\)/);
    assert.match(CLIENT, /data-para=\{index\}/);
  });

  test('uses React text rendering for authored prose and keeps feedback wiring', () => {
    assert.doesNotMatch(CLIENT, /dangerouslySetInnerHTML/);
    assert.match(CLIENT, /AverFeedback\?\.attachCardFlag/);
    assert.match(CLIENT, /AverFeedback\?\.mountSurvey/);
    assert.match(CLIENT, /hasAudio:\s*true/);
    assert.match(CLIENT, /webExplanation && expanded[\s\S]{0,120}\? <WebExplanationPanel/);
    assert.match(CLIENT, /: hasSolutionDetail \? <>[\s\S]{0,160}<SolutionSection label="Dịch đoạn chứa đáp án"/);
    assert.doesNotMatch(WEB_PANEL, /candidate_skill_codes/);
    assert.match(WEB_PANEL, /Đánh dấu mốc đang nghe/);
    assert.match(CLIENT, /getCurrentTime\?\(\)/);
    assert.match(WEB_PANEL, /same_source_repair/);
  });

  test('keeps an expandable fallback when a submitted item has no authored solution', () => {
    assert.match(CLIENT, /hasSolutionDetail/);
    // The fallback now states why the solution is missing (web_explanation_access, RV-04).
    assert.match(CLIENT, /<p className="lr-sol__empty">\{reviewExplanationUnavailableReason\(webExplanationAccess\)\}<\/p>/);
    assert.match(REVIEW_CONTEXT, /Câu này chưa có lời giải chi tiết\./);
    assert.match(CLIENT, /aria-expanded=\{expanded\}/);
  });
});

describe('Listening review route ownership and rollback', () => {
  test('ships native route metadata, exact stylesheet cascade and shared audio player', () => {
    assert.match(PAGE, /Chữa bài Listening/);
    assert.match(LAYOUT, /listening-review\.css/);
    assert.match(LAYOUT, /listening-review-next\.css/);
    assert.match(LAYOUT, /web-explanation-panel\.css/);
    assert.match(LAYOUT, /audio-player\.js/);
    assert.match(LAYOUT, /feedback-widgets\.js/);
    assert.match(LAYOUT, /utilityLayer=\{false\}/);
    assert.match(LAYOUT, /chrome="none"/);
    assert.doesNotMatch(NEXT_CSS, /#[0-9a-fA-F]{3,8}\b/);
  });

  test('ships a theme-safe correction desk with visible focus and touch targets', () => {
    assert.match(CLIENT, /BÀN CHỮA BÀI/);
    assert.match(CLIENT, /selected=\{currentQuestion === item\.q_num\}/);
    assert.match(WEB_PANEL, /className="wex-progress"/);
    assert.match(NEXT_CSS, /--exam-surface-page:\s*var\(--av-surface-page\)/);
    assert.match(NEXT_CSS, /\.lr-nav-q\s*\{[^}]*min-width:\s*44px;[^}]*height:\s*44px/s);
    assert.match(NEXT_CSS, /@media \(prefers-reduced-motion: reduce\)/);
    assert.doesNotMatch(NEXT_CSS, /#[0-9a-fA-F]{3,8}\b|(?:color|background(?:-color)?):\s*(?:white|black)\b/);
    assert.doesNotMatch(WEB_PANEL_CSS, /#[0-9a-fA-F]{3,8}\b|(?:color|background(?:-color)?):\s*(?:white|black)\b/);
  });

  test('all completion/result entry points now use the clean native URL', () => {
    assert.match(MOCK, /`\/listening\/review\?attempt_id=/);
    assert.doesNotMatch(MOCK, /\/pages\/listening-review\.html\?attempt_id=/);
  });

  test('retired legacy HTML fixture remains an explicit parity target', () => {
    assert.match(LEGACY_HTML, /id="lr-transcript-pane"/);
  });
});


test('review accepts null self-check score, hides historical short bands, and labels mixed papers', () => {
  const item = { q_num: 1, self_check: true, correct: null, user_answer: 'mine', expected: 'reference' };
  const self = normalizeListeningReview(fixture({ score: null, max_score: 0, score_mode: 'self_check_only', review: [item] }));
  assert.equal(self.score, null);
  assert.equal(listeningBandLabel(self), 'Không chấm điểm');
  assert.equal(listeningBandLabel(normalizeListeningReview(fixture())), 'Không quy đổi band');
  const mixed = normalizeListeningReview(fixture({ score: 1, max_score: 1, score_mode: 'mixed', review: [item, { q_num: 2, correct: true }] }));
  assert.equal(listeningBandLabel(mixed), 'Không quy đổi band · 1 câu tự đối chiếu');
});


test('mobile review keeps both summary labels visible in a wrapping second row', () => {
  assert.doesNotMatch(NEXT_CSS, /\.lr-summary span:(?:first|last)-child\s*\{\s*display:\s*none/);
  const mobile = NEXT_CSS.slice(NEXT_CSS.indexOf('@media (max-width: 560px)'));
  assert.match(mobile, /\.lr-topbar\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(mobile, /\.lr-topbar__right\s*\{[^}]*width:\s*100%/);
  assert.match(mobile, /\.lr-summary\s*\{[^}]*white-space:\s*normal/);
  assert.match(mobile, /\.lr-summary span\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere/);
});

describe('D-133 — listeningReviewWrongScopeCopy', () => {
  test('only incorrect returns incorrect summary and skills eyebrow', () => {
    assert.deepEqual(listeningReviewWrongScopeCopy({ incorrect: 2, unanswered: 0 }), {
      summary: 'Bắt đầu từ các câu sai, nghe lại rồi mở lời giải.',
      skillsEyebrow: 'TỪ CÁC CÂU SAI',
    });
  });

  test('only unanswered returns unanswered summary and skills eyebrow', () => {
    assert.deepEqual(listeningReviewWrongScopeCopy({ incorrect: 0, unanswered: 1 }), {
      summary: 'Bắt đầu từ các câu bỏ trống, nghe lại rồi mở lời giải.',
      skillsEyebrow: 'TỪ CÁC CÂU BỎ TRỐNG',
    });
  });

  test('both incorrect and unanswered returns combined summary and skills eyebrow', () => {
    assert.deepEqual(listeningReviewWrongScopeCopy({ incorrect: 1, unanswered: 2 }), {
      summary: 'Bắt đầu từ các câu sai và câu bỏ trống, nghe lại rồi mở lời giải.',
      skillsEyebrow: 'TỪ CÁC CÂU SAI VÀ BỎ TRỐNG',
    });
  });

  test('zero missed returns null', () => {
    assert.equal(listeningReviewWrongScopeCopy({ incorrect: 0, unanswered: 0 }), null);
  });
});
