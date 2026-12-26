// PUBLICSITE-0059 G05-T03 — pure content rules of the public home page.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { homeCourseView, homeFaqs, levelRange, notOpenLabel, sampleBands } from '../lib/home-content.mjs';

const full = {
  slug: 'writing', title: 'Khoá Writing for IELTS', summary: 'Task 1 và Task 2.', status: 'open',
  tuition_vnd: 1200000, access_days: 90, ai_credits: 20, level_from: 'B1', level_to: 'B2', lesson_count: 30,
};

test('homeCourseView: every field comes from the data', () => {
  const v = homeCourseView(full);
  assert.equal(v.name, 'Khoá Writing for IELTS');
  assert.equal(v.summary, 'Task 1 và Task 2.');
  assert.equal(v.level, 'B1 – B2');
  assert.equal(v.lessons, '30 bài');
  assert.equal(v.tuition, '1.200.000 đ');
  assert.equal(v.access, '90 ngày');
  assert.equal(v.credits, '20 lượt');
  assert.equal(v.notOpen, null);
});

test('homeCourseView: a field without a value is null, never 0 or an empty string', () => {
  const v = homeCourseView({ slug: 's', title: 'T', status: 'coming_soon', tuition_vnd: 0, ai_credits: 0, access_days: null, lesson_count: 0, summary: '  ' });
  for (const key of ['summary', 'level', 'lessons', 'tuition', 'access', 'credits']) assert.equal(v[key], null, key);
  assert.equal(v.notOpen, 'Sắp mở');
});

test('homeCourseView: closed or coming-soon course shows no tuition but its expected date', () => {
  const closed = homeCourseView({ ...full, status: 'closed', expected_open_on: '2027-01-15' });
  assert.equal(closed.tuition, null);
  assert.equal(closed.expectedOpen, '15/01/2027');
  assert.equal(homeCourseView(full).expectedOpen, null);
  assert.equal(homeCourseView({ ...full, status: 'coming_soon' }).tuition, null);
});

test('notOpenLabel: open → none, coming soon → "Sắp có", closed → "Tạm đóng đăng ký"', () => {
  assert.equal(notOpenLabel({ status: 'open' }), null);
  assert.equal(notOpenLabel({ status: 'coming_soon' }), 'Sắp mở');
  assert.equal(notOpenLabel({ status: 'closed' }), 'Tạm đóng đăng ký');
});

test('levelRange: one bound, both, same, none', () => {
  assert.equal(levelRange({ level_from: 'A2' }), 'A2');
  assert.equal(levelRange({ level_to: 'B2' }), 'B2');
  assert.equal(levelRange({ level_from: 'B1', level_to: 'B1' }), 'B1');
  assert.equal(levelRange({}), null);
});

test('homeFaqs: no placeholder, no number the data does not hold; registration questions follow the flag', () => {
  const on = homeFaqs({ commerce: true });
  const off = homeFaqs({ commerce: false });
  assert.ok(on.length > off.length);
  for (const { q, a } of [...on, ...off]) {
    assert.ok(q && a);
    assert.doesNotMatch(`${q} ${a}`, /XXX|\b549\b/);
  }
  assert.ok(on.some((f) => f.q.startsWith('Đăng ký khoá học')));
  assert.ok(!off.some((f) => /Đăng ký khoá học|Nên bắt đầu|Thời hạn truy cập/.test(f.q)), 'no question about pages that answer 404');
  assert.ok(off.some((f) => f.q.includes('lớp offline')), 'the offline-class answer stays');
});

test('homeFaqs: trial answer promises Writing samples only when > 0 and drops Speaking samples when 0 (HOME-FAQ-SAMPLE-TRUTH-1)', () => {
  const trialOf = (opts) => homeFaqs({ commerce: false, ...opts }).find((f) => f.q === 'Có học thử trước khi đăng ký không?')?.a ?? '';

  const withWriting = trialOf({ writingSamples: 12 });
  assert.match(withWriting, /bài mẫu Writing \(mỗi đề ba bài 7\.5, 7\.0 và 6\.0\)/);
  assert.match(withWriting, /đề Speaking có câu trả lời mẫu/);

  for (const empty of [0, null, undefined]) {
    const answer = trialOf({ writingSamples: empty });
    assert.doesNotMatch(answer, /bài mẫu Writing/);
    assert.doesNotMatch(answer, /7\.5/);
    assert.doesNotMatch(answer, /đang bổ sung/);
    assert.match(answer, /kiến thức Writing/);
  }

  const noSpeaking = trialOf({ writingSamples: 12, speakingTotal: 0 });
  assert.match(noSpeaking, /bài mẫu Writing/);
  assert.doesNotMatch(noSpeaking, /đề Speaking/);
  assert.doesNotMatch(noSpeaking, /đang bổ sung/);

  const unknownSpeaking = trialOf({ writingSamples: 0, speakingTotal: null });
  assert.match(unknownSpeaking, /đề Speaking có câu trả lời mẫu/);

  const bothZero = trialOf({ writingSamples: 0, speakingTotal: 0 });
  assert.equal(bothZero, 'Có. Thư viện miễn phí mở cho mọi người, không cần tài khoản: kiến thức Writing, ngữ pháp và từ vựng.');

  const onlyShipped = trialOf({ writingSamples: 0, writingGuides: 0, speakingTotal: 0 });
  assert.equal(onlyShipped, 'Có. Thư viện miễn phí mở cho mọi người, không cần tài khoản: ngữ pháp và từ vựng.');
});

test('sampleBands: first paragraph of each band, notes from the deltas, null without a 7.5 text', () => {
  const sample = {
    essays: { '7.5': { text: 'A1\n\nA2' }, '7.0': { text: 'B1' }, '6.0': { text: '' } },
    delta_75_70: [{ why: 'x' }, { why: null }, { why: 'y' }],
    delta_70_60: [{ why: 'z' }],
  };
  const bands = sampleBands(sample);
  assert.deepEqual(bands.map((b) => b.band), ['7.5', '7.0']);
  assert.equal(bands[0].text, 'A1');
  assert.deepEqual(bands[0].notes, ['x', 'y']);
  assert.equal(bands[0].title, 'Từ 7.0 lên 7.5');
  assert.deepEqual(bands[1].notes, ['z']);
  assert.equal(sampleBands({ essays: { '7.0': { text: 'B1' } } }), null);
  assert.equal(sampleBands(null), null);
});
