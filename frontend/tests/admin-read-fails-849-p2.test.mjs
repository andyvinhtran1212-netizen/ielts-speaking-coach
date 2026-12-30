import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalizeUser } from '../lib/admin-users-model.mjs';
import { formatMetric, normalizeVocabStatsPayload } from '../lib/admin-vocab-stats-model.mjs';

describe('mục 849 Nhánh 2 (F-4): admin models preserve null instead of fabricating 0 or dropping whole block', () => {
  it('normalizeUser keeps null sessions_today when lookup fails and keeps real 0 as 0', () => {
    const failed = normalizeUser({
      id: 'u1',
      email: 'u1@example.com',
      display_name: 'An',
      role: 'student',
      sessions_today: null,
      sessions_today_lookup_failed: true,
    });
    assert.equal(failed.sessions_today, null);
    assert.equal(failed.sessions_today_lookup_failed, true);

    const realZero = normalizeUser({
      id: 'u2',
      email: 'u2@example.com',
      display_name: 'Bình',
      role: 'student',
      sessions_today: 0,
      sessions_today_lookup_failed: false,
    });
    assert.equal(realZero.sessions_today, 0);
    assert.equal(realZero.sessions_today_lookup_failed, false);
  });

  it('normalizeVocabStatsPayload keeps valid metrics when one metric is null/invalid', () => {
    const partial = normalizeVocabStatsPayload({
      vocab_bank_total: 120,
      fp_reports_total: null,
      fp_rate_percent: null,
      users_with_vocab_enabled: 15,
      failures: ['fp_reports_total'],
    });
    assert.ok(partial);
    assert.equal(partial.vocab_bank_total, 120);
    assert.equal(partial.fp_reports_total, null);
    assert.equal(partial.fp_rate_percent, null);
    assert.equal(partial.users_with_vocab_enabled, 15);
    assert.deepEqual(partial.failures, ['fp_reports_total']);
    assert.equal(formatMetric(partial.fp_reports_total), '—');
    assert.equal(formatMetric(partial.vocab_bank_total), '120');

    const emptyReal = normalizeVocabStatsPayload({
      vocab_bank_total: 0,
      fp_reports_total: 0,
      fp_rate_percent: 0,
      users_with_vocab_enabled: 0,
      failures: [],
    });
    assert.equal(emptyReal.vocab_bank_total, 0);
    assert.equal(emptyReal.fp_reports_total, 0);
    assert.equal(emptyReal.fp_rate_percent, 0);
    assert.equal(emptyReal.users_with_vocab_enabled, 0);
    assert.deepEqual(emptyReal.failures, []);

    assert.equal(normalizeVocabStatsPayload({}), null);

    const allFailedWithReasons = normalizeVocabStatsPayload({
      failures: ['fp_reports_total'],
    });
    assert.ok(allFailedWithReasons);
    assert.equal(allFailedWithReasons.vocab_bank_total, null);
    assert.deepEqual(allFailedWithReasons.failures, ['fp_reports_total']);
  });
});
