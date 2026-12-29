import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  SPEAKING_CELL_STATES,
  SPEAKING_DAILY_DAYS_OPTIONS,
  defaultSpeakingDailyDays,
  formatDayShort,
  formatTaskTooltip,
  groupTasksByDay,
  normalizeSpeakingDailyPayload,
  normalizeSpeakingPerformancePayload,
  speakingSessionHref,
} from '../lib/admin-class-speaking-boards-model.mjs';

test('defaultSpeakingDailyDays picks 7 on narrow screens (<600px) and 21 otherwise', () => {
  assert.deepEqual(SPEAKING_DAILY_DAYS_OPTIONS, [7, 21, 60]);
  assert.equal(defaultSpeakingDailyDays(390), 7);
  assert.equal(defaultSpeakingDailyDays(599), 7);
  assert.equal(defaultSpeakingDailyDays(600), 21);
  assert.equal(defaultSpeakingDailyDays(1280), 21);
  assert.equal(defaultSpeakingDailyDays(undefined), 21);
});

test('speakingSessionHref builds encoded admin session URL or returns null', () => {
  assert.equal(speakingSessionHref('sess-123'), '/admin/speaking/sessions?session=sess-123');
  assert.equal(speakingSessionHref('a/b c'), '/admin/speaking/sessions?session=a%2Fb%20c');
  assert.equal(speakingSessionHref('   '), null);
  assert.equal(speakingSessionHref(null), null);
});

test('formatDayShort and groupTasksByDay preserve column order and group consecutive days', () => {
  assert.equal(formatDayShort('2026-12-09'), '09/12');
  assert.equal(formatDayShort('bad'), 'bad');

  const tasks = [
    { id: 't1', title: 'Task 1', day: '2026-12-08', due_at: '2026-12-08T16:59:00Z' },
    { id: 't2', title: 'Task 2', day: '2026-12-09', due_at: '2026-12-09T10:00:00Z' },
    { id: 't3', title: 'Task 3', day: '2026-12-09', due_at: '2026-12-09T15:00:00Z' },
  ];
  const groups = groupTasksByDay(tasks);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].label, '08/12');
  assert.deepEqual(groups[0].tasks.map((t) => t.id), ['t1']);
  assert.equal(groups[1].label, '09/12');
  assert.deepEqual(groups[1].tasks.map((t) => t.id), ['t2', 't3']);
  assert.deepEqual(groupTasksByDay([]), []);
});

test('formatTaskTooltip formats due time in Vietnam timezone', () => {
  const tip = formatTaskTooltip({
    id: 't1',
    title: 'Speaking Part 2',
    day: '2026-12-09',
    due_at: '2026-12-09T16:59:00Z',
  });
  assert.ok(tip.includes('Speaking Part 2'));
  assert.ok(tip.includes('23:59'));
  assert.match(tip, /0?9\/12\/(20)?26/);
});

test('normalizeSpeakingDailyPayload validates all 5 states, preserves order, distinguishes none vs missing', () => {
  assert.deepEqual(SPEAKING_CELL_STATES, ['done', 'late', 'missing', 'pending', 'none']);

  const parsed = normalizeSpeakingDailyPayload({
    tasks: [
      { id: 't1', title: 'B1', day: '2026-12-01', due_at: '2026-12-01T15:00:00Z' },
      { id: 't2', title: 'B2', day: '2026-12-02', due_at: '2026-12-02T15:00:00Z' },
      { id: 't3', title: 'B3', day: '2026-12-03', due_at: '2026-12-03T15:00:00Z' },
      { id: 't4', title: 'B4', day: '2026-12-04', due_at: '2026-12-04T15:00:00Z' },
      { id: 't5', title: 'B5', day: '2026-12-05', due_at: null },
    ],
    students: [
      {
        student_id: 'st-2',
        name: 'Zed Student',
        student_code: 'HV02',
        activated: true,
        cells: [
          { state: 'done', score: 6.5, session_id: 's1' },
          { state: 'late', score: 6.0, session_id: 's2' },
          { state: 'missing', score: null, session_id: null },
          { state: 'pending', score: null, session_id: null },
          { state: 'none', score: null, session_id: null },
        ],
        done: 2,
        missing: 1,
        streak: 1,
        avg_band: 6.25,
      },
      {
        student_id: 'st-1',
        name: 'An Student',
        student_code: null,
        activated: false,
        cells: [
          { state: 'none', score: null, session_id: null },
          { state: 'none', score: null, session_id: null },
          { state: 'none', score: null, session_id: null },
          { state: 'none', score: null, session_id: null },
          { state: 'none', score: null, session_id: null },
        ],
        done: 0,
        missing: 0,
        streak: 0,
        avg_band: null,
      },
    ],
    assignment_count: 5,
    stale: false,
  });

  assert.ok(parsed);
  assert.deepEqual(parsed.students.map((s) => s.student_id), ['st-2', 'st-1']);
  assert.equal(parsed.students[0].cells[2].state, 'missing');
  assert.equal(parsed.students[0].cells[4].state, 'none');
  assert.notEqual(parsed.students[0].cells[2].state, parsed.students[0].cells[4].state);
  assert.equal(parsed.students[1].activated, false);
});

test('normalizeSpeakingDailyPayload fails closed on malformed payloads', () => {
  assert.equal(normalizeSpeakingDailyPayload(null), null);
  assert.equal(normalizeSpeakingDailyPayload({}), null);
  assert.equal(
    normalizeSpeakingDailyPayload({
      tasks: [{ id: 't1', title: 'B1', day: '2026-12-01', due_at: null }],
      students: [{ student_id: 'st-1', name: 'An', activated: true, cells: [], done: 0, missing: 0, streak: 0, avg_band: null }],
      assignment_count: 1,
      stale: false,
    }),
    null,
  );
  assert.equal(
    normalizeSpeakingDailyPayload({
      tasks: [{ id: 't1', title: 'B1', day: '2026-12-01', due_at: null }],
      students: [{ student_id: 'st-1', name: 'An', activated: true, cells: [{ state: 'unknown', score: null, session_id: null }], done: 0, missing: 0, streak: 0, avg_band: null }],
      assignment_count: 1,
      stale: false,
    }),
    null,
  );
  assert.equal(
    normalizeSpeakingDailyPayload({
      tasks: [],
      students: [],
      assignment_count: 0,
      stale: 'nope',
    }),
    null,
  );
});

test('normalizeSpeakingPerformancePayload keeps exact backend flag labels, separates student vs work flags, preserves order', () => {
  const parsed = normalizeSpeakingPerformancePayload({
    items: [
      {
        student_id: 'st-b',
        name: 'Bình',
        student_code: 'HV02',
        activated: true,
        assigned: 6,
        submitted: 4,
        late: 1,
        missing: 2,
        bands: [5.5, 6.0],
        latest_band: 6.0,
        avg_band: 5.75,
        student_flags: [{ code: 'two_missing', severity: 'high', label: 'Thiếu 2 bài liên tiếp', why: 'Chưa nộp 2 bài gần nhất', action: 'Nhắc học viên' }],
        work_flags: [{ code: 'ai_unverified', severity: 'medium', label: 'Điểm máy chưa kiểm', why: 'Cần giáo viên rà lại audio', action: null }],
        flag_level: 'high',
      },
      {
        student_id: 'st-a',
        name: 'An',
        student_code: null,
        activated: false,
        assigned: 0,
        submitted: 0,
        late: 0,
        missing: 0,
        bands: [],
        latest_band: null,
        avg_band: null,
        student_flags: [],
        work_flags: [],
        flag_level: null,
      },
    ],
    assignment_count: 6,
    kinds: ['daily', 'lesson'],
  });

  assert.ok(parsed);
  assert.deepEqual(parsed.items.map((r) => r.student_id), ['st-b', 'st-a']);
  assert.equal(parsed.items[0].student_flags[0].label, 'Thiếu 2 bài liên tiếp');
  assert.equal(parsed.items[0].student_flags[0].why, 'Chưa nộp 2 bài gần nhất');
  assert.equal(parsed.items[0].work_flags[0].label, 'Điểm máy chưa kiểm');
  assert.equal(parsed.items[0].work_flags[0].why, 'Cần giáo viên rà lại audio');
  assert.equal(parsed.items[1].activated, false);
});

test('normalizeSpeakingPerformancePayload fails closed on malformed payloads', () => {
  assert.equal(normalizeSpeakingPerformancePayload(null), null);
  assert.equal(normalizeSpeakingPerformancePayload({ items: [], assignment_count: -1 }), null);
  assert.equal(
    normalizeSpeakingPerformancePayload({
      items: [{
        student_id: 'st-1',
        name: 'An',
        activated: true,
        assigned: 1,
        submitted: 0,
        late: 0,
        missing: 1,
        bands: [],
        latest_band: null,
        avg_band: null,
        student_flags: [{ code: 'x', severity: 'low', label: 'Bad', why: 'Bad' }],
        work_flags: [],
        flag_level: null,
      }],
      assignment_count: 1,
    }),
    null,
  );
});

test('normalizeSpeakingDailyPayload preserves valid optional reason on none cells and drops unknown reason (920)', () => {
  const parsed = normalizeSpeakingDailyPayload({
    tasks: [
      { id: 't1', title: 'B1', day: '2026-12-01', due_at: null },
      { id: 't2', title: 'B2', day: '2026-12-02', due_at: null },
      { id: 't3', title: 'B3', day: '2026-12-03', due_at: null },
      { id: 't4', title: 'B4', day: '2026-12-04', due_at: null },
    ],
    students: [{
      student_id: 'st-1',
      name: 'An',
      activated: false,
      cells: [
        { state: 'none', score: null, session_id: null, reason: 'left' },
        { state: 'none', score: null, session_id: null, reason: 'no-account' },
        { state: 'none', score: null, session_id: null, reason: 'unknown-future' },
        { state: 'none', score: null, session_id: null },
      ],
      done: 0,
      missing: 0,
      streak: 0,
      avg_band: null,
    }],
    assignment_count: 4,
    stale: false,
  });

  assert.ok(parsed);
  assert.deepEqual(SPEAKING_CELL_STATES, ['done', 'late', 'missing', 'pending', 'none']);
  assert.equal(parsed.students[0].cells[0].reason, 'left');
  assert.equal(parsed.students[0].cells[1].reason, 'no-account');
  assert.equal('reason' in parsed.students[0].cells[2], false);
  assert.equal('reason' in parsed.students[0].cells[3], false);
});
