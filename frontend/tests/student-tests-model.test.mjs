import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatMockSubmittedAt,
  normalizePublishedMockResults,
} from '../lib/student-tests-model.mjs';

describe('normalizePublishedMockResults', () => {
  test('extracts released mock results and ignores unreleased or non-mock rows', () => {
    const out = normalizePublishedMockResults({
      results: [
        {
          kind: 'mock',
          id: 'sit-released-1',
          title: 'Mock Test Tháng 12',
          submitted_at: '2026-12-05T10:30:00Z',
          state: 'released',
          overall: 7.5,
          pending_skills: [],
          href: '/mock/result?sitting=sit-released-1',
        },
        {
          kind: 'mock',
          id: 'sit-pending-1',
          title: 'Mock Test Đang Chờ',
          submitted_at: '2026-12-06T08:00:00Z',
          state: 'reviewing',
          overall: null,
          href: '/mock/result?sitting=sit-pending-1',
        },
        {
          kind: 'listening_full',
          id: 'att-1',
          title: 'Listening Full 1',
          submitted_at: '2026-12-04T09:00:00Z',
          state: null,
          href: '/listening/review?attempt_id=att-1',
        },
      ],
      results_next_cursor: 'cursor-2',
      degraded: [],
    });

    assert.deepEqual(out, {
      ok: true,
      items: [
        {
          id: 'sit-released-1',
          title: 'Mock Test Tháng 12',
          submittedAt: '2026-12-05T10:30:00Z',
          overall: 7.5,
          pendingSkills: [],
          href: '/tests/mock/result?sitting=sit-released-1',
        },
      ],
      nextCursor: 'cursor-2',
    });
  });

  test('distinguishes degraded or malformed payloads from a valid empty list', () => {
    assert.deepEqual(
      normalizePublishedMockResults({ results: [], results_next_cursor: null, degraded: [] }),
      { ok: true, items: [], nextCursor: null },
    );
    assert.deepEqual(
      normalizePublishedMockResults({ results: [], degraded: ['results'] }),
      { ok: false, items: [], nextCursor: null },
    );
    assert.deepEqual(
      normalizePublishedMockResults({ exams: [] }),
      { ok: false, items: [], nextCursor: null },
    );
    assert.deepEqual(normalizePublishedMockResults(null), { ok: false, items: [], nextCursor: null });
  });
});

describe('formatMockSubmittedAt', () => {
  test('formats valid ISO timestamps and returns empty string on invalid input', () => {
    assert.ok(formatMockSubmittedAt('2026-12-05T10:30:00Z').includes('2026'));
    assert.equal(formatMockSubmittedAt('not-a-date'), '');
    assert.equal(formatMockSubmittedAt(null), '');
  });
});
