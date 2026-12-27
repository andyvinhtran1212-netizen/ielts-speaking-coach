import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  MOCK_WRITING_GUIDANCE,
  MOCK_WRITING_TIME_SHARE_TOTAL,
  canDiscardWritingDrafts,
  chooseWritingDraft,
  configuredMockSections,
  formatMockTime,
  isMockSubmitSettled,
  mockExamParams,
  mockExamView,
  mockPlayerHref,
  mockWritingTasks,
  mockWritingTimeAllocation,
  normalizeMockExamState,
  parseLocalWritingDraft,
} from '../lib/mock-exam-model.mjs';

const ROOT = join(import.meta.dirname, '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');

const payload = (overrides = {}) => ({
  sitting: {
    id: 'sitting-1', mock_exam_id: 'exam-1', user_id: 'user-1', status: 'lrw_in_progress', sealed: true,
    listening_attempt_id: 'listen-1', reading_attempt_id: 'read-1', listening_submitted_at: null,
    reading_submitted_at: null, writing_submitted_at: null,
    writing_submission: { task1: { text: 'server', submitted_at: '2026-08-17T00:00:00Z' }, task2: { text: '' } },
  },
  exam: {
    listening_test_id: 'listen-test', reading_test_code: 'READ-1', reading_title: 'Mock 1',
    writing_task1: { id: 'w1', task_type: 'task1_academic', title: 'Task 1', prompt_text: 'Write.', prompt_image_url: null },
    writing_task2: { id: 'w2', task_type: 'task2', title: 'Task 2', prompt_text: 'Discuss.', prompt_image_url: null },
    speaking_topic_set: { part1: ['General'] }, writing_minutes: 45, review_sla_days: 3,
  },
  exam_mode: 'sequential', assigned_skills: null, active_section: 'reading',
  collected_section: null, section_time_left_seconds: 120, section_duration_seconds: 3600,
  ...overrides,
});

test('mock query and sitting identity fail closed', () => {
  assert.deepEqual(mockExamParams('code=M1'), { code: 'M1', sittingId: null });
  assert.deepEqual(mockExamParams('sitting=s1'), { code: null, sittingId: 's1' });
  assert.throws(() => mockExamParams(''), /missing-mock-exam-identity/);
  assert.throws(() => normalizeMockExamState(payload(), 'other'), /identity-mismatch/);
  assert.throws(() => normalizeMockExamState(payload({ active_section: 'invented' })), /invalid-mock-state/);
});

test('route state respects canonical status, collect pause and retake assignment', () => {
  const open = normalizeMockExamState(payload());
  assert.equal(mockExamView(open), 'section');
  assert.deepEqual(configuredMockSections(open), ['listening', 'reading', 'writing']);
  const paused = normalizeMockExamState(payload({ collected_section: 'reading' }));
  assert.equal(mockExamView(paused), 'waiting');
  const retake = normalizeMockExamState(payload({
    exam_mode: 'retake', assigned_skills: ['writing', 'bad'], active_section: 'not_started',
  }));
  assert.deepEqual(configuredMockSections(retake), ['writing']);
  assert.equal(mockExamView(retake), 'retake-menu');
});

test('reviewed sitting remains a valid submitted state while awaiting release', () => {
  const reviewed = normalizeMockExamState(payload({
    active_section: 'not_started',
    sitting: { ...payload().sitting, status: 'reviewed' },
  }));
  assert.equal(mockExamView(reviewed), 'submitted');
});

test('player launch uses stable Gate E admission and preserves mock identity', () => {
  const state = normalizeMockExamState(payload());
  assert.equal(mockPlayerHref(state, 'listening'), '/core-player/launch?surface=listening_test&id=listen-test&sitting_id=sitting-1&mock_embed=1&from=mock');
  assert.equal(mockPlayerHref(state, 'reading'), '/core-player/launch?surface=reading_exam&test_id=READ-1&sitting_id=sitting-1&mock_embed=1&from=mock');
});

test('Writing guidance keeps the canonical IELTS task minimums and weighting', () => {
  assert.deepEqual(MOCK_WRITING_GUIDANCE, {
    task1: { minWords: 150, timeShare: 1, scoreWeight: 1 },
    task2: { minWords: 250, timeShare: 2, scoreWeight: 2 },
  });
  assert.equal(MOCK_WRITING_TIME_SHARE_TOTAL, 3);
  assert.deepEqual(mockWritingTimeAllocation(3600), {
    totalMinutes: 60, task1Minutes: 20, task2Minutes: 40,
  });
  assert.deepEqual(mockWritingTimeAllocation(2400), {
    totalMinutes: 40, task1Minutes: 13, task2Minutes: 27,
  });
  assert.deepEqual(mockWritingTimeAllocation(60), {
    totalMinutes: 1, task1Minutes: null, task2Minutes: null,
  });
  assert.deepEqual(mockWritingTimeAllocation(null, 45), {
    totalMinutes: 45, task1Minutes: 15, task2Minutes: 30,
  });
  assert.deepEqual(mockWritingTimeAllocation(0, 45), {
    totalMinutes: 1, task1Minutes: null, task2Minutes: null,
  });
  assert.deepEqual(mockWritingTimeAllocation(-1, 45), {
    totalMinutes: 45, task1Minutes: 15, task2Minutes: 30,
  });
  assert.equal(normalizeMockExamState(payload()).exam.writingTask1.taskType, 'task1_academic');
  assert.equal(normalizeMockExamState(payload()).exam.writingMinutes, 45);
  assert.equal(normalizeMockExamState(payload({ exam: {
    ...payload().exam, writing_minutes: undefined,
  } })).exam.writingMinutes, 60);
});

test('writing recovery prefers an explicitly unsynced local deletion and otherwise compares copies', () => {
  const unsyncedEmpty = parseLocalWritingDraft(JSON.stringify({ text: '', ts: 1, synced: false }));
  assert.deepEqual(chooseWritingDraft({ text: 'server', submittedAt: '2026-08-17T00:00:00Z' }, unsyncedEmpty), { text: '', localWon: true });
  const oldLocal = parseLocalWritingDraft(JSON.stringify({ text: 'old', ts: 1, synced: null }));
  assert.deepEqual(chooseWritingDraft({ text: 'new', submittedAt: '2026-08-17T00:00:00Z' }, oldLocal), { text: 'new', localWon: false });
});

test('collection never discards a newer Writing draft that the server did not acknowledge', () => {
  const server = {
    task1: { text: 'older server copy' },
    task2: { text: 'same copy' },
  };
  const unsynced = {
    task1: parseLocalWritingDraft(JSON.stringify({ text: 'newer local copy', ts: 2, synced: false })),
    task2: parseLocalWritingDraft(JSON.stringify({ text: 'same copy', ts: 2, synced: false })),
  };
  assert.equal(canDiscardWritingDrafts(server, unsynced), false);
  assert.equal(canDiscardWritingDrafts(server, {
    ...unsynced,
    task1: parseLocalWritingDraft(JSON.stringify({ text: 'older server copy', ts: 2, synced: false })),
  }), true);
  assert.equal(canDiscardWritingDrafts(server, {
    ...unsynced,
    task1: parseLocalWritingDraft(JSON.stringify({ text: 'acknowledged copy', ts: 2, synced: true })),
  }), false);
});

test('submit reconciliation treats Writing collect as settled only after its stamp', () => {
  const collectedWriting = normalizeMockExamState(payload({ active_section: 'writing', collected_section: 'writing' }));
  assert.equal(isMockSubmitSettled(collectedWriting, 'writing'), false);
  const movedWithoutStamp = normalizeMockExamState(payload({ active_section: 'done', section_time_left_seconds: 0 }));
  assert.equal(isMockSubmitSettled(movedWithoutStamp, 'writing'), false);
  const stamped = normalizeMockExamState(payload({
    active_section: 'writing', collected_section: 'writing',
    sitting: { ...payload().sitting, writing_submitted_at: '2026-08-17T01:00:00Z' },
  }));
  assert.equal(isMockSubmitSettled(stamped, 'writing'), true);
  assert.equal(formatMockTime(3661), '1:01:01');
});

test('native route owns the clean path and both Next child players expose a same-origin flush bridge', () => {
  assert.ok(existsSync(join(ROOT, 'app', '(authed-mock-exam)', 'mock-exam', 'page.tsx')));
  const parent = read('app', '(authed-mock-exam)', 'mock-exam', 'mock-exam-runner.tsx');
  const reading = read('app', '(authed-reading-player)', 'reading', 'exam', 'session', 'reading-exam-session.tsx');
  const listening = read('app', '(authed-listening-player)', 'listening', 'test', 'session', 'listening-test-session.tsx');
  for (const token of ['mock-embed-unsaved-answers', 'finalWritingBodyRef', 'window.location.origin', 'SpeakingDebt']) {
    assert.ok(parent.includes(token), token);
  }
  for (const child of [reading, listening]) {
    assert.match(child, /event\.origin !== window\.location\.origin/);
    assert.match(child, /type: 'mock-flushed'/);
  }
  assert.doesNotMatch(parent, /dangerouslySetInnerHTML|pages\/mock-exam\.html|pages\/practice\.html/);
});

test('a private Task 1 chart that could not be signed is surfaced, not silently dropped (B10)', () => {
  const failed = normalizeMockExamState(payload({
    exam: { ...payload().exam, writing_task1: { ...payload().exam.writing_task1, prompt_image_lookup_failed: true } },
  }));
  assert.equal(failed.exam.writingTask1.promptImageUrl, null);
  assert.equal(failed.exam.writingTask1.promptImageLookupFailed, true);
  const ok = normalizeMockExamState(payload({
    exam: { ...payload().exam, writing_task1: { ...payload().exam.writing_task1, prompt_image_url: 'https://x/sign/a.png' } },
  }));
  assert.equal(ok.exam.writingTask1.promptImageLookupFailed, false);
  const runner = readFileSync(new URL('../app/(authed-mock-exam)/mock-exam/mock-exam-runner.tsx', import.meta.url), 'utf8');
  assert.match(runner, /prompt\?\.promptImageLookupFailed \? <p className="me-prompt-image-failed" role="alert">/);
});

test('the runner respects live subsets and can open the speaking-only pending card', () => {
  const live = normalizeMockExamState(payload({ assigned_skills: ['reading'], active_section: 'listening' }));
  assert.deepEqual(configuredMockSections(live), ['reading']);
  assert.equal(mockExamView(live), 'waiting');
  const speaking = normalizeMockExamState(payload({
    exam_mode: 'retake', assigned_skills: ['speaking'], active_section: 'not_started',
    sitting: { ...payload().sitting, status: 'speaking_pending' },
  }));
  assert.deepEqual(configuredMockSections(speaking), []);
  assert.equal(mockExamView(speaking), 'submitted');
});

// ── MOCK-CUSTOM-COMBO-1 (item 1235): exams that are not the full IELTS set ──
const customState = ({ listening = null, reading = null, tasks = [], types = [], ...rest } = {}) => {
  const base = payload();
  const writing = (slot) => tasks.includes(`task${slot}`)
    ? { id: `w${slot}`, task_type: types[slot - 1], title: 'Fake', prompt_text: 'Fake.', prompt_image_url: null } : null;
  return normalizeMockExamState(payload({
    sitting: { ...base.sitting, writing_submission: { task1: { text: '' }, task2: { text: '' } } },
    exam: {
      ...base.exam, listening_test_id: listening, reading_test_code: reading,
      writing_task1: writing(1), writing_task2: writing(2), writing_tasks_set: tasks,
    },
    active_section: 'not_started', ...rest,
  }));
};

test('a custom exam has only the steps it set', () => {
  assert.deepEqual(configuredMockSections(customState({ reading: 'R' })), ['reading']);
  assert.deepEqual(configuredMockSections(customState({ listening: 'L', reading: 'R' })), ['listening', 'reading']);
  assert.deepEqual(configuredMockSections(customState({ tasks: ['task1'], types: ['task2'] })), ['writing']);
  // The room already opened Writing: the step stays.
  assert.deepEqual(configuredMockSections(customState({ reading: 'R', active_section: 'writing' })), ['reading', 'writing']);
});

test('Writing time is shared by the type of the tasks, and one task takes all of it', () => {
  const split = (tasks, types) => mockWritingTimeAllocation(3600, 60, mockWritingTasks(customState({ tasks, types })));
  assert.deepEqual(split(['task1', 'task2'], ['task1_academic', 'task2']), mockWritingTimeAllocation(3600));
  assert.deepEqual(split(['task1', 'task2'], ['task1_academic', 'task1_general']), { totalMinutes: 60, task1Minutes: 30, task2Minutes: 30 });
  assert.deepEqual(split(['task1'], ['task2']), { totalMinutes: 60, task1Minutes: 60, task2Minutes: null });
});
