/**
 * mock-writing-autosave.test.mjs — LEGACYJS-0075 W6 model & DOM behavioral checks.
 *
 * `frontend/public/js/mock-exam-runner.js` was retired in W6 in favour of
 * Next `MockExamRunner` (`mock-exam-runner.tsx`), `MockWritingRoom`
 * (`mock-writing-room.tsx`), and `lib/mock-exam-model.mjs`.
 * Live DOM lifecycle (in-flight save superseded by edit -> `pagehide`
 * `keepalive: true`, plus `visibilitychange` hidden + `pagehide` integrity)
 * is verified in `frontend/tests/react/reading-w6-behavior.test.tsx`.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  canDiscardWritingDrafts,
  chooseWritingDraft,
  parseLocalWritingDraft,
  reconcileMockWritingCopy,
} from '../lib/mock-exam-model.mjs';

describe('Next Mock Writing autosave model invariants', () => {
  test('pre-JSON bare draft strings and JSON envelopes both parse cleanly', () => {
    assert.deepEqual(parseLocalWritingDraft('older bare essay text'), {
      text: 'older bare essay text',
      timestamp: 0,
      synced: null,
    });
    assert.deepEqual(parseLocalWritingDraft(JSON.stringify({ text: 'draft v2', ts: 1200, synced: false })), {
      text: 'draft v2',
      timestamp: 1200,
      synced: false,
    });
  });

  test('unsynced local draft wins over stale server copy and blocks premature discard', () => {
    const unsynced = parseLocalWritingDraft(JSON.stringify({ text: 'typed offline', ts: 100, synced: false }));
    assert.deepEqual(chooseWritingDraft({ text: 'server older', submittedAt: '2026-12-01T00:00:00Z' }, unsynced), {
      text: 'typed offline',
      localWon: true,
    });
    assert.equal(canDiscardWritingDrafts({ task1: { text: 'server older' }, task2: { text: '' } }, { task1: unsynced, task2: null }), false);
    assert.equal(canDiscardWritingDrafts({ task1: { text: 'typed offline' }, task2: { text: '' } }, { task1: unsynced, task2: null }), true);
  });

  test('reconcileMockWritingCopy schedules automatic resend when server text is unchanged from copy base', () => {
    const plan = reconcileMockWritingCopy({
      copy: { answers: { task1: { value: 'local addition', baseValue: 'ack v1' } } },
      legacy: {},
      server: { open: true, task1: 'ack v1', task2: '' },
      ownerMatches: true,
    });
    assert.deepEqual(plan.resend, [{ task: 'task1', value: 'local addition' }]);
    assert.deepEqual(plan.ask, []);
  });
});
