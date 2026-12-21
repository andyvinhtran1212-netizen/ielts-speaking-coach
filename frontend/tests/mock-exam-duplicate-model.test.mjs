// MOCK-EXAM-DUPLICATE-1 (item 376, D-404): the body "Nhân bản kỳ thi" sends
// to POST /admin/mock-exams copies settings only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { buildDuplicateBody, duplicateDateFields, duplicateTitle, missingSettings, missingSettingsPatch } from '../lib/mock-exam-duplicate-model.mjs';

// A source row as GET /admin/mock-exams returns it, with every column the copy must NOT carry.
const SOURCE = Object.freeze({
  id: 'e1', code: 'KT1', title: 'Thi thử cuối khoá', status: 'published', exam_mode: 'sequential', exam_mode_v2: 'live',
  total_minutes: 165, reading_minutes: 60, writing_minutes: 60, review_sla_days: 5, post_test_capture_required: true,
  cohort_id: 'c1', skills: ['writing', 'listening'], allow_early_advance: true,
  starts_at: '2026-12-01T01:00:00Z', open_from: '2026-12-01T01:00:00Z', open_until: '2026-12-02T01:00:00Z',
  draft_state: { step: 'schedule' }, listening_test_id: 'L1', reading_test_id: 'R1', writing_task1_prompt_id: 'W1',
  writing_task2_prompt_id: 'W2', speaking_topic_set: ['t1'], is_open: true, active_section: 'reading', audience_count: 26,
});
const COPIED = ['code', 'title', 'private_content_copy', 'exam_mode', 'total_minutes', 'reading_minutes', 'writing_minutes',
  'review_sla_days', 'post_test_capture_required', 'cohort_id'];

describe('buildDuplicateBody', () => {
  test('flag on: settings plus skills and allow_early_advance, nothing from the source schedule, papers or draft step', () => {
    const out = buildDuplicateBody(SOURCE, { code: ' KT2 ', title: 'Bản sao', startsAt: '2026-12-24T19:30' }, true);
    assert.equal(out.ok, true);
    assert.deepEqual(out.value, {
      code: 'KT2', title: 'Bản sao', private_content_copy: true, exam_mode: 'live', total_minutes: 165, reading_minutes: 60,
      writing_minutes: 60, review_sla_days: 5, post_test_capture_required: true, cohort_id: 'c1',
      skills: ['listening', 'writing'], allow_early_advance: true, starts_at: '2026-12-24T19:30:00+07:00',
    });
  });

  test('flag on with no date typed: no starts_at at all', () => {
    const out = buildDuplicateBody(SOURCE, { code: 'KT2', title: 'Bản sao' }, true);
    assert.deepEqual(Object.keys(out.value).sort(), [...COPIED, 'skills', 'allow_early_advance'].sort());
  });

  test('flag off: no migration-445 field (skills, allow_early_advance, starts_at, draft_state)', () => {
    const out = buildDuplicateBody(SOURCE, { code: 'KT2', title: 'Bản sao', startsAt: '2026-12-24T19:30' }, false);
    assert.deepEqual(Object.keys(out.value).sort(), [...COPIED].sort());
  });

  test('flag off: the window the admin typed becomes open_from/open_until', () => {
    const out = buildDuplicateBody(SOURCE, { code: 'KT2', title: 'B', openFrom: '2026-12-24T08:00', openUntil: '2026-12-25T23:59' }, false);
    assert.equal(out.value.open_from, '2026-12-24T08:00:00+07:00');
    assert.equal(out.value.open_until, '2026-12-25T23:59:00+07:00');
    assert.equal(out.value.starts_at, undefined);
  });

  test('refuses a missing code or title and a window that closes before it opens', () => {
    assert.deepEqual(buildDuplicateBody(SOURCE, { code: ' ', title: 'B' }, true), { ok: false, error: 'Nhập mã kỳ thi mới.' });
    assert.deepEqual(buildDuplicateBody(SOURCE, { code: 'K', title: '' }, true), { ok: false, error: 'Nhập tên kỳ thi.' });
    assert.deepEqual(
      buildDuplicateBody(SOURCE, { code: 'K', title: 'B', openFrom: '2026-12-25T08:00', openUntil: '2026-12-24T08:00' }, false),
      { ok: false, error: 'Giờ đóng phải sau giờ mở.' },
    );
  });

  test('a self-paced source keeps its mode and asks for a window even with the flag on', () => {
    const selfPaced = { ...SOURCE, exam_mode: 'retake', exam_mode_v2: 'self_paced' };
    assert.equal(duplicateDateFields(selfPaced, true), 'window');
    assert.equal(duplicateDateFields(SOURCE, true), 'starts_at');
    assert.equal(duplicateDateFields(SOURCE, false), 'window');
    assert.equal(buildDuplicateBody(selfPaced, { code: 'K', title: 'B' }, true).value.exam_mode, 'self_paced');
  });

  test('drops malformed settings instead of sending them', () => {
    const out = buildDuplicateBody({ id: 'e1', total_minutes: 0, reading_minutes: '60', cohort_id: '', post_test_capture_required: 'yes' }, { code: 'K', title: 'B' }, false);
    assert.deepEqual(out.value, { code: 'K', title: 'B', private_content_copy: true, exam_mode: 'live' });
  });
});

test('duplicateTitle adds the copy suffix', () => {
  assert.equal(duplicateTitle(SOURCE), 'Thi thử cuối khoá (bản sao)');
  assert.equal(duplicateTitle({ title: '  ' }), 'Kỳ thi (bản sao)');
});

describe('missingSettings (read-back after a failed create)', () => {
  const body = buildDuplicateBody(SOURCE, { code: 'KT2', title: 'Bản sao', startsAt: '2026-12-24T19:30' }, true).value;
  const stored = { id: 'e2', code: 'KT2', title: 'Bản sao', exam_mode: 'sequential', exam_mode_v2: 'live', private_content_copy: true,
    total_minutes: 165, reading_minutes: 60, writing_minutes: 60, review_sla_days: 5, post_test_capture_required: true, cohort_id: 'c1',
    skills: ['writing', 'listening'], allow_early_advance: true, starts_at: '2026-12-24T12:30:00+00:00' };

  test('a complete row misses nothing (legacy mode name, other skill order, UTC timestamp)', () => {
    assert.deepEqual(missingSettings(body, stored), []);
  });

  test('a row without the follow-up write lists the 445 settings and the patch restores only those', () => {
    const missing = missingSettings(body, { ...stored, skills: null, allow_early_advance: false, starts_at: null });
    assert.deepEqual(missing, ['skills', 'allow_early_advance', 'starts_at']);
    assert.deepEqual(missingSettingsPatch(body, missing), {
      skills: ['listening', 'writing'], allow_early_advance: true, starts_at: '2026-12-24T19:30:00+07:00',
    });
  });
});
