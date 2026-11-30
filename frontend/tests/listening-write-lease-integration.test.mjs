// LISTENLEASE-0105 client wiring (FR-004 to FR-007, FR-009): source contracts of
// the room surfaces, plus the resume normaliser. Behaviour of the pure model is
// in listening-write-lease-model.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { normalizeListeningResume } from '../lib/listening-test-controller.mjs';

const dir = new URL('../app/(authed-listening-player)/listening/test/session/', import.meta.url);
const session = readFileSync(new URL('listening-test-session.tsx', dir), 'utf8');
const room = readFileSync(new URL('listening-test-room.tsx', dir), 'utf8');
const runner = readFileSync(new URL('../app/(authed-mock-exam)/mock-exam/mock-exam-runner.tsx', import.meta.url), 'utf8');

test('FR-009: the resume read carries write_guarded and defaults to false', () => {
  const base = { attempt_id: 'a1', started_at: '2026-11-30T00:00:00Z', answers: [] };
  assert.equal(normalizeListeningResume({ attempt: { ...base, write_guarded: true } }).write_guarded, true);
  assert.equal(normalizeListeningResume({ attempt: base }).write_guarded, false);
});

test('FR-009: a guarded attempt opens the guard-aware room even with the flag off', () => {
  assert.match(session, /ownedAttempt\.write_guarded && !examRoom\) setExamRoom\(true\)/);
});

test('FR-004: the on-device copy is replayed only after the lease is taken', () => {
  const boot = session.slice(session.indexOf('const boot = useCallback'), session.indexOf('const bootWithRecovery'));
  assert.doesNotMatch(boot, /planLocalCopyReplay/);
  assert.match(session, /\/write-lease\$\{suffix\}/);
  assert.match(session, /planLeaseReplay\(pending, stored\)/);
  assert.match(session, /caught\?\.status !== 404\) throw caught/); // 404 = legacy attempt
});

test('FR-005: guarded saves carry token and base, never overwrite a non-blank conflict', () => {
  assert.match(session, /guardedSaveBody\(\{ qNum, value, base: ackedRef\.current\.get\(qNum\) \?\? null, token: lease\.token \}\)/);
  assert.match(session, /conflictIsHarmless\(verdict\.stored\)/);
  assert.match(session, /addDivergence\(divergencesRef\.current/);
  assert.match(session, /verdict\.kind === 'expired'\) \{ await renewLease\(\)/);
  assert.match(room, /data-lease-chooser/);
  assert.match(room, /Keep mine/);
  assert.match(room, /Use saved answer/);
});

test('FR-006: submit, abandon and the embedded mock carry the token', () => {
  assert.match(session, /postWith\(path, leaseBody\(leaseRef\.current\.token\), headers/);
  assert.match(session, /abandon`, leaseRef\.current\.token \? leaseBody/);
  assert.match(session, /leaseToken: leaseRef\.current\.token/);
  assert.match(runner, /event\.data\?\.leaseToken/);
  assert.match(runner, /lease_token: embedLeaseTokenRef\.current/);
});

test('FR-005/FR-006: a lost lease is read-only and blocks submit', () => {
  assert.match(session, /leaseRef\.current\.lost\) \{ setSubmitBlocked/);
  assert.match(session, /divergencesRef\.current\.length\) \{ setSubmitBlocked/);
  assert.match(room, /data-lease-lost/);
  assert.match(room, /Use this tab/);
});

test('FR-007: the room has a labelled volume slider wired to the audio element', () => {
  assert.match(room, /aria-label="Volume"/);
  assert.match(room, /type="range" min=\{0\} max=\{1\}/);
  assert.match(session, /audio\.volume = Math\.min\(1, Math\.max\(0, volume\)\)/);
});
