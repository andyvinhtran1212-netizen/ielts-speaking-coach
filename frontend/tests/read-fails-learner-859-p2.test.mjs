import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalizeAuthProfile } from '../lib/auth-wire-model.mjs';
import { isWritingLocked, METRIC_FORMATTERS } from '../lib/home-metrics.mjs';

describe('mục 859 Nhánh 2 (Gói J): frontend handles null/unavailable truthfully', () => {
  it('B: isWritingLocked does not treat permissions_unavailable as locked', () => {
    assert.equal(isWritingLocked({ writing: false, permissions_unavailable: true }), false);
    assert.equal(isWritingLocked({ writing: false, permissions_unavailable: false }), true);
    assert.equal(isWritingLocked({ writing: false }), true);
    assert.equal(isWritingLocked({ writing: true }), false);
  });

  it('C: vocabulary formatter shows unavailable message when flashcards_due is null, never 0 due', () => {
    const unavailable = METRIC_FORMATTERS.vocabulary({
      words_learned: 5,
      flashcards_due: null,
      wallet_words: 5,
      quiz_words_mastered: 0,
      unavailable: ['flashcards_due'],
    });
    assert.equal(unavailable.sub, 'Chưa tải được thẻ đến hạn');
    assert.equal(unavailable.primary.value, '5');

    const realZero = METRIC_FORMATTERS.vocabulary({
      words_learned: 0,
      flashcards_due: 0,
      wallet_words: 0,
      quiz_words_mastered: 0,
      unavailable: [],
    });
    assert.equal(realZero.sub, 'Bắt đầu lưu từ mới');
  });

  it('C: a failed Quick-Check read is named, and an empty wallet is then unknown, not 0', () => {
    const failed = { words_learned: 0, flashcards_due: 0, wallet_words: 0, quiz_words_mastered: null, quiz_sessions: null, unavailable: ['quiz_sessions'] };
    assert.deepEqual(METRIC_FORMATTERS.vocabulary(failed), { primary: { value: '—', unit: 'từ' }, sub: 'Chưa tải được phần Quick-Check' });
    assert.equal(METRIC_FORMATTERS.vocabulary({ ...failed, words_learned: 7, wallet_words: 7 }).primary.value, '7');
  });

  it('D: normalizeAuthProfile accepts null total_sessions only when stats_unavailable is true', () => {
    const base = {
      id: 'u1',
      email: 'u1@example.com',
      display_name: 'An',
      avatar_url: null,
      role: 'user',
      is_active: true,
      onboarding_completed: true,
      target_band: 7,
      exam_date: null,
      self_level: null,
      preferred_topics: [],
      timezone: 'Asia/Ho_Chi_Minh',
      weekly_goal: 5,
      notification_email: true,
      joined_at: null,
    };

    const failPayload = { ...base, stats: { total_sessions: null, avg_band: null, joined_at: null, stats_unavailable: true } };
    assert.ok(normalizeAuthProfile(failPayload));

    const badPayload = { ...base, stats: { total_sessions: null, avg_band: null, joined_at: null, stats_unavailable: false } };
    assert.equal(normalizeAuthProfile(badPayload), null);

    const zeroPayload = { ...base, stats: { total_sessions: 0, avg_band: null, joined_at: null, stats_unavailable: false } };
    assert.ok(normalizeAuthProfile(zeroPayload));
  });
});
