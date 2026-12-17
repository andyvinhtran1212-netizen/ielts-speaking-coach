// LISTENLEASE-0105 FR-009: the resume normaliser. The room behaviour (lease, save,
// chooser, submit, abandon, volume) is covered by tests/react/listening-test-room-lease.test.tsx;
// the pure model by listening-write-lease-model.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeListeningResume } from '../lib/listening-test-controller.mjs';

test('FR-009: the resume read carries write_guarded and defaults to false', () => {
  const base = { attempt_id: 'a1', started_at: '2026-11-30T00:00:00Z', answers: [] };
  assert.equal(normalizeListeningResume({ attempt: { ...base, write_guarded: true } }).write_guarded, true);
  assert.equal(normalizeListeningResume({ attempt: base }).write_guarded, false);
});
