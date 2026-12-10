import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatReadingMultiWeakTrend,
  readingReviewAttemptHref,
  resolveReadingMultiWeakModel,
} from '../lib/reading-review-multi-weak.mjs';

const LABELS = {
  inference: 'Suy luận',
  detail: 'Chi tiết / số liệu',
  scanning: 'Định vị thông tin',
  main_idea: 'Ý chính',
  writer_view_YNNG: 'Quan điểm tác giả (Yes / No / Not Given)',
};

function makeSkill(skillTag, { level = 'weak', current = [1, 4], aggregate = [4, 12, 33], direction = 'declining', delta = -12 } = {}) {
  return {
    skill_tag: skillTag,
    label: skillTag,
    diagnostic_level: level,
    current: { correct: current[0], total: current[1], accuracy_pct: Math.round((current[0] / current[1]) * 100) },
    aggregate: { correct: aggregate[0], total: aggregate[1], accuracy_pct: aggregate[2] },
    trend: { direction, delta_pct: delta, previous_accuracy_pct: aggregate[2] - delta, attempts_seen: 3 },
  };
}

describe('reading-review-multi-weak helper', () => {
  test('hides when attempts_considered < 2 or payload lacks diagnostic count', () => {
    assert.equal(resolveReadingMultiWeakModel({ attempts_considered: 1, selected_attempt_id: 'a1', skills: [] }, 'a1', LABELS).mode, 'hidden');
    assert.equal(resolveReadingMultiWeakModel({ attempt_id: 'a1', review: [] }, 'a1', LABELS).mode, 'hidden');
    assert.equal(resolveReadingMultiWeakModel(null, 'a1', LABELS).mode, 'error');
  });

  test('filters strictly from skills (not focus_skills) for non-strong and current.total >= 3 before slicing 3', () => {
    const payload = {
      selected_attempt_id: 'a2',
      attempts_considered: 3,
      focus_skills: [
        makeSkill('detail', { current: [0, 2] }),
        makeSkill('inference', { current: [1, 5] }),
        makeSkill('scanning', { level: 'watch', current: [2, 3] }),
      ],
      skills: [
        makeSkill('detail', { current: [0, 2] }), // filtered out (< 3 questions)
        makeSkill('inference', { current: [1, 5], aggregate: [4, 15, 27], direction: 'improving', delta: 12 }),
        makeSkill('scanning', { level: 'watch', current: [2, 3], aggregate: [7, 10, 70], direction: 'stable', delta: 0 }),
        makeSkill('main_idea', { level: 'strong', current: [4, 4] }), // filtered out (strong)
        makeSkill('writer_view_YNNG', { level: 'weak', current: [1, 4], aggregate: [3, 9, 33], direction: 'declining', delta: -15 }),
        makeSkill('skimming', { level: 'weak', current: [0, 4] }), // 4th valid, capped at 3
      ],
    };

    const out = resolveReadingMultiWeakModel(payload, 'a2', LABELS);
    assert.equal(out.mode, 'ready');
    assert.deepEqual(out.items.map((item) => item.skillTag), ['inference', 'scanning', 'writer_view_YNNG']);
    assert.equal(out.items[0].label, 'Suy luận');
    assert.equal(out.items[0].currentText, 'Lượt này 1/5');
    assert.equal(out.items[0].aggregateText, 'Gộp 3 lượt gần nhất 4/15 · 27%');
    assert.equal(out.items[0].trendText, 'Xu hướng: Cải thiện (+12% so với lượt trước)');
    assert.equal(out.items[1].trendText, 'Xu hướng: Ổn định so với lượt trước');
    assert.equal(out.items[2].trendText, 'Xu hướng: Giảm (-15% so với lượt trước)');
    assert.equal(out.items[0].practiceHref, '/reading/skill?skill=inference');
    assert.equal(out.items[2].practiceHref, '/reading/skill?skill=writer_view_TFNG');
  });

  test('returns stale_attempt when selected_attempt_id differs from current attemptId without carrying old from/sitting', () => {
    const out = resolveReadingMultiWeakModel(
      { selected_attempt_id: 'a-latest', attempts_considered: 4, skills: [makeSkill('inference')] },
      'a-old',
      LABELS,
    );
    assert.equal(out.mode, 'stale_attempt');
    assert.equal(out.message, 'Phân tích nhiều lượt tính theo lượt mới nhất');
    assert.equal(out.latestHref, '/reading/review?attempt_id=a-latest');
    assert.deepEqual(out.items, []);
    assert.equal(readingReviewAttemptHref('a-latest'), '/reading/review?attempt_id=a-latest');
    assert.equal(out.latestHref.includes('from='), false);
    assert.equal(out.latestHref.includes('sitting='), false);
  });

  test('returns empty message when no skill qualifies after filtering', () => {
    const out = resolveReadingMultiWeakModel(
      {
        selected_attempt_id: 'a2',
        attempts_considered: 2,
        skills: [makeSkill('inference', { level: 'strong', current: [4, 4] }), makeSkill('detail', { current: [0, 2] })],
      },
      'a2',
      LABELS,
    );
    assert.equal(out.mode, 'empty');
    assert.equal(out.message, 'Chưa có kỹ năng nào dưới 75% (đủ ≥ 3 câu) qua 2 lượt gần nhất');
  });

  test('formats trend messages cleanly using lượt terminology without đề and compares only latest vs previous attempt', () => {
    const cases = [
      formatReadingMultiWeakTrend({ direction: 'improving', delta_pct: 14, attempts_seen: 3 }),
      formatReadingMultiWeakTrend({ direction: 'improving', delta_pct: 0, attempts_seen: 3 }),
      formatReadingMultiWeakTrend({ direction: 'declining', delta_pct: -11, attempts_seen: 3 }),
      formatReadingMultiWeakTrend({ direction: 'declining', delta_pct: null, attempts_seen: 2 }),
      formatReadingMultiWeakTrend({ direction: 'stable', delta_pct: 2, attempts_seen: 4 }),
      formatReadingMultiWeakTrend({ direction: 'first_attempt', delta_pct: null, attempts_seen: 1 }),
    ];
    assert.deepEqual(cases, [
      'Xu hướng: Cải thiện (+14% so với lượt trước)',
      'Xu hướng: Cải thiện so với lượt trước',
      'Xu hướng: Giảm (-11% so với lượt trước)',
      'Xu hướng: Giảm so với lượt trước',
      'Xu hướng: Ổn định so với lượt trước',
      'Xu hướng: Mới xuất hiện ở lượt này',
    ]);
    const DE_WORD_RE = /(^|[^\p{L}])đề(?=[^\p{L}]|$)/iu;
    assert.match('chọn đề khác', DE_WORD_RE);
    for (const line of cases) {
      assert.doesNotMatch(line, DE_WORD_RE);
      assert.doesNotMatch(line, /Ổn định qua \d+ lượt/);
    }
    assert.equal(readingReviewAttemptHref('a/1'), '/reading/review?attempt_id=a%2F1');
  });

  test('does not claim multi-attempt stability across 0%, 100%, 50%, 50% series when latest two match', () => {
    const trend = {
      direction: 'stable',
      delta_pct: 0,
      previous_accuracy_pct: 50,
      attempts_seen: 4,
    };
    const formatted = formatReadingMultiWeakTrend(trend);
    assert.equal(formatted, 'Xu hướng: Ổn định so với lượt trước');
    assert.doesNotMatch(formatted, /Ổn định qua \d+ lượt/);

    const resolved = resolveReadingMultiWeakModel(
      {
        selected_attempt_id: 'a4',
        attempts_considered: 4,
        skills: [
          {
            skill_tag: 'inference',
            label: 'Suy luận',
            diagnostic_level: 'weak',
            current: { correct: 2, total: 4, accuracy_pct: 50 },
            aggregate: { correct: 8, total: 16, accuracy_pct: 50 },
            trend,
          },
        ],
      },
      'a4',
      LABELS,
    );
    assert.equal(resolved.mode, 'ready');
    assert.equal(resolved.items[0].trendText, 'Xu hướng: Ổn định so với lượt trước');
    assert.doesNotMatch(resolved.items[0].trendText, /Ổn định qua \d+ lượt/);
  });
});
