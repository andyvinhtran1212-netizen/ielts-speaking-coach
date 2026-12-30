import test from 'node:test';
import assert from 'node:assert/strict';

import {
  canOpenSelfPractice,
  formatElapsedCountUp,
  normalizeSelfPracticeEligibility,
  selfPracticeQuotaBannerText,
  selfPracticeRetryHref,
} from '../lib/writing-self-practice-model.mjs';
import {
  normalizeWritingQueueFilters,
  normalizeWritingQueueRow,
  writingQueueApiPath,
  writingQueueSearch,
} from '../lib/admin-writing-queue-model.mjs';

test('normalizeSelfPracticeEligibility keeps server limit without hardcoding 3', () => {
  const elig = normalizeSelfPracticeEligibility({
    enabled: true,
    eligible: true,
    reason: null,
    limit: 5,
    used: 1,
    remaining: 4,
    quota_date: '2026-12-04',
    reset_at: '2026-12-05T00:00:00+07:00',
    active_sessions: [{ session_id: 's1', prompt_id: 'p1', status: 'in_progress', word_count: 12 }],
  });
  assert.equal(elig.limit, 5);
  assert.equal(elig.remaining, 4);
  assert.equal(elig.activeSessions.length, 1);
  assert.match(selfPracticeQuotaBannerText(elig).text, /4\/5 bài tự luyện/);

  const locked = normalizeSelfPracticeEligibility({ enabled: true, eligible: true, limit: 4, used: 4, remaining: 0 });
  const banner = selfPracticeQuotaBannerText(locked);
  assert.equal(banner.tone, 'locked');
  assert.equal(banner.text, 'Bạn đã nộp đủ 4 bài hôm nay. Mở lại lúc 00:00. Bài đang viết dở vẫn mở và lưu được.');
});

test('canOpenSelfPractice: a draft always, a new essay only with a turn left', () => {
  const elig = (over = {}) => normalizeSelfPracticeEligibility({
    enabled: true, eligible: true, limit: 3, used: 3, remaining: 0,
    active_sessions: [{ session_id: 's1', prompt_id: 'p1' }], ...over,
  });
  assert.equal(canOpenSelfPractice(elig(), 'p1'), true);
  assert.equal(canOpenSelfPractice(elig(), 'p2'), false);
  assert.equal(canOpenSelfPractice(elig({ remaining: 1 }), 'p2'), true);
  assert.equal(canOpenSelfPractice(elig({ eligible: false }), 'p1'), false);
  assert.equal(canOpenSelfPractice(elig({ enabled: false }), 'p1'), false);
  assert.equal(canOpenSelfPractice(null, 'p1'), false);
});

test('formatElapsedCountUp formats mm:ss and hh:mm:ss cleanly', () => {
  assert.equal(formatElapsedCountUp(0), '00:00');
  assert.equal(formatElapsedCountUp(65), '01:05');
  assert.equal(formatElapsedCountUp(3661), '1:01:01');
});

test('selfPracticeRetryHref encodes prompt id only when retry_eligible is true', () => {
  assert.equal(selfPracticeRetryHref({ retry_eligible: false, retry_prompt_id: 'p1' }), null);
  assert.equal(selfPracticeRetryHref({ retry_eligible: true, retry_prompt_id: '' }), null);
  assert.equal(
    selfPracticeRetryHref({ retry_eligible: true, retry_prompt_id: 'p-123' }),
    '/writing/dashboard?self_practice_prompt_id=p-123',
  );
});

test('admin-writing-queue-model preserves default URLs and maps selfPractice filter + badge', () => {
  assert.equal(writingQueueApiPath({ lane: 'all', cohortId: '' }), '/admin/writing/essay-queue?limit=25&offset=0&mock=false');
  assert.equal(
    writingQueueApiPath({ lane: 'all', cohortId: '', selfPractice: 'only' }),
    '/admin/writing/essay-queue?limit=25&offset=0&mock=false&self_practice=true',
  );
  assert.equal(
    writingQueueApiPath({ lane: 'graded', cohortId: '', selfPractice: 'exclude' }),
    '/admin/writing/essay-queue?limit=25&offset=0&mock=false&status=graded&self_practice=false',
  );
  assert.equal(normalizeWritingQueueFilters({ self_practice: 'true' }).selfPractice, 'only');
  assert.equal(writingQueueSearch({ lane: 'graded', selfPractice: 'only' }), 'self_practice=only');

  const row = normalizeWritingQueueRow({
    id: 'e1',
    task_type: 'task2',
    status: 'delivered',
    created_at: '2026-12-04T00:00:00Z',
    is_self_practice: true,
  });
  assert.equal(row.isSelfPractice, true);
});
