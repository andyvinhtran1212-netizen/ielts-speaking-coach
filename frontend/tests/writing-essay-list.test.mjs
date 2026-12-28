import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { essayFilter, essayRow, filterEssays, withEssayFilter } from '../lib/writing-essay-list.mjs';

const essay = (over = {}) => ({
  id: 'e', task_type: 'task2', prompt_preview: 'Cities', status: 'delivered',
  created_at: '2026-12-21T05:00:00+00:00', overall_band_score: 6, ...over,
});
const pick = ({ status, view, download, toPromptBank }) => [status, view, download, toPromptBank];

describe('writing-essay-list: what a row says and offers', () => {
  it('has one answer for every status the server sends', () => {
    const answers = {
      pending: ['Chờ chấm', null, false, false],
      submitted: ['Chờ chấm', null, false, false],
      grading: ['Chờ chấm', null, false, false],
      graded: ['Đang duyệt', 'Xem bài', false, false],
      reviewed: ['Đang duyệt', 'Xem bài', false, false],
      delivered: ['Band 6.0', 'Xem phiếu', true, false],
      failed: ['Chưa chấm được', null, false, false],
      something_new: ['Chờ chấm', null, false, false],
    };
    for (const [status, answer] of Object.entries(answers)) assert.deepEqual(pick(essayRow(essay({ status }))), answer, status);
  });

  it('lets the flag win over a returned result: no band, no download, no "Mới"', () => {
    const row = essayRow(essay({ is_flagged: true, has_new_feedback: true }));
    assert.deepEqual(pick(row), ['Bị đánh dấu', 'Xem bài', false, false]);
    assert.equal(row.isNew, false);
  });

  it('keeps a sealed mock result closed, and never writes an empty band', () => {
    assert.deepEqual(pick(essayRow(essay({ overall_band_score: null, result_sealed: true }))), ['Chờ công bố', null, false, false]);
    for (const band of [null, undefined, '', 'x']) assert.equal(essayRow(essay({ overall_band_score: band })).status, 'Đã chấm');
    assert.equal(essayRow(essay({ overall_band_score: '6.5' })).status, 'Band 6.5');
  });

  it('says that a released mock essay without feedback has none, and only that one', () => {
    const mock = (over) => essay({ mock_sitting_id: 'sit-1', delivered_at: null, ...over });
    for (const status of ['pending', 'grading', 'graded', 'reviewed']) {
      assert.deepEqual(pick(essayRow(mock({ status }))), ['Chưa có phần chữa', 'Xem bài', false, false], status);
      assert.deepEqual(filterEssays([mock({ status })], 'pending'), [], status);
      // Returned once and being marked again, or still sealed: the old words.
      for (const over of [{ delivered_at: '2026-12-20T05:00:00Z' }, { mock_sitting_id: null }, { mock_sitting_id: undefined }]) {
        assert.notEqual(essayRow(mock({ status, ...over })).status, 'Chưa có phần chữa', status);
        assert.equal(filterEssays([mock({ status, ...over })], 'pending').length, 1, status);
      }
    }
    assert.equal(essayRow(mock({ status: 'failed' })).status, 'Chưa chấm được');
    assert.equal(essayRow(mock({ status: 'pending', is_flagged: true })).status, 'Bị đánh dấu');
    assert.equal(essayRow(mock({ status: 'delivered' })).status, 'Band 6.0');
  });

  it('sends only a failed self-practice essay to the prompt bank; an assigned one goes to the teacher', () => {
    const own = essayRow(essay({ status: 'failed', is_self_practice: true }));
    assert.equal(own.toPromptBank, true);
    assert.match(own.note, /hệ thống sẽ hoàn lại/);
    const assigned = essayRow(essay({ status: 'failed' }));
    assert.equal(assigned.toPromptBank, false);
    assert.match(assigned.note, /nhắn giáo viên/);
  });

  it('writes the task, the day and "Tự luyện", and leaves out what is missing', () => {
    assert.match(essayRow(essay({ is_self_practice: true })).facts, /^Task 2 · 21\/12\/2026 · Tự luyện$/);
    assert.equal(essayRow(essay({ task_type: null, created_at: null, prompt_preview: ' ' })).facts, 'Bài viết');
    assert.equal(essayRow(essay({ prompt_preview: ' ' })).prompt, '(Đề bài)');
  });
});

describe('writing-essay-list: filters', () => {
  const list = [
    essay({ id: 'done' }),
    essay({ id: 'sealed', result_sealed: true }),
    essay({ id: 'waiting', status: 'grading' }),
    essay({ id: 'checking', status: 'reviewed' }),
    essay({ id: 'broken', status: 'failed' }),
    essay({ id: 'flagged', status: 'graded', is_flagged: true }),
  ];
  const ids = (filter) => filterEssays(list, filter).map((e) => e.id);

  it('keeps the old groups, with sealed results among the waiting ones', () => {
    assert.deepEqual(ids('all'), list.map((e) => e.id));
    assert.deepEqual(ids('delivered'), ['done']);
    assert.deepEqual(ids('pending'), ['sealed', 'waiting', 'checking', 'flagged']);
    assert.deepEqual(ids('flagged'), ['flagged']);
  });

  it('reads `filter=` from the address and writes it back without touching the rest', () => {
    assert.equal(essayFilter('?tab=essays&filter=pending'), 'pending');
    for (const search of ['', '?filter=', '?filter=PENDING', '?filter=x']) assert.equal(essayFilter(search), 'all');
    assert.equal(withEssayFilter('?tab=essays', 'pending'), '?tab=essays&filter=pending');
    assert.equal(withEssayFilter('?tab=essays&filter=pending', 'all'), '?tab=essays');
    assert.equal(withEssayFilter('?filter=pending', 'all'), '');
  });
});
