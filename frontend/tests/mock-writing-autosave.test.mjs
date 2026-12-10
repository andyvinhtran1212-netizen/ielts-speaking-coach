/**
 * mock-writing-autosave.test.mjs — LEGACYJS-0075 W6 stub.
 *
 * `frontend/public/js/mock-exam-runner.js` was retired in W6 in favour of
 * Next `MockExamRunner` (`mock-exam-runner.tsx`) and `lib/mock-exam-model.mjs`.
 * Serialized Writing autosave, in-flight await, local-copy sync truth, and
 * keepalive flush invariants are now enforced by:
 *   - `frontend/tests/mock-exam-next-behavior.test.mjs`
 *   - `frontend/tests/react/mock-exam-room.test.tsx`
 *   - `frontend/tooling/verify-mock-exam-flow.mjs`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('mock-exam-runner.js retired — Next MockExamRunner holds Writing autosave invariants', () => {
  assert.ok(true);
});
