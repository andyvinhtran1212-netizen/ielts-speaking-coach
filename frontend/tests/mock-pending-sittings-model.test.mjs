import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { pendingMockSittings } from '../lib/mock-pending-sittings-model.mjs';

describe('pendingMockSittings (MOCK-PENDING-SITTINGS-1 / D-129)', () => {
  test('excludes released, void, registered, and lrw_in_progress while keeping all 5 pending statuses', () => {
    const rows = [
      { sitting_id: 's-reg', code: 'M-1', title: 'Registered', status: 'registered' },
      { sitting_id: 's-live', code: 'M-2', title: 'In Progress', status: 'lrw_in_progress' },
      { sitting_id: 's-rel', code: 'M-3', title: 'Released', status: 'released' },
      { sitting_id: 's-void', code: 'M-4', title: 'Void', status: 'void' },
      { sitting_id: 's-lrw', code: 'M-5', title: 'LRW Submitted', status: 'lrw_submitted' },
      { sitting_id: 's-spk', code: 'M-6', title: 'Speaking Pending', status: 'speaking_pending' },
      { sitting_id: 's-all', code: 'M-7', title: 'All Submitted', status: 'all_submitted' },
      { sitting_id: 's-rev', code: 'M-8', title: 'Under Review', status: 'under_review' },
      { sitting_id: 's-done', code: 'M-9', title: 'Reviewed', status: 'reviewed' },
    ];
    const result = pendingMockSittings(rows);
    assert.deepEqual(
      result.map((item) => item.sittingId),
      ['s-spk', 's-lrw', 's-all', 's-rev', 's-done'],
    );
  });

  test('places speaking_pending first and gates start CTA on explicit learner-start eligibility', () => {
    const rows = [
      { sitting_id: 'wait-newest', code: 'W1', title: 'Wait 1', status: 'all_submitted' },
      { sitting_id: 'spk-viva', code: 'S1', title: 'Scheduled Viva', status: 'speaking_pending', speaking_mode: 'viva', can_start_speaking: false },
      { sitting_id: 'wait-reviewed', code: 'W2', title: 'Reviewed 1', status: 'reviewed' },
      { sitting_id: 'spk-default', code: 'S2', title: 'Default Spk', status: 'speaking_pending' },
      { sitting_id: 'spk-start', code: 'S3', title: 'Startable Spk', status: 'speaking_pending', can_start_speaking: true },
    ];
    const result = pendingMockSittings(rows);
    assert.deepEqual(
      result.map((item) => item.sittingId),
      ['spk-viva', 'spk-default', 'spk-start', 'wait-newest', 'wait-reviewed'],
    );
    assert.equal(result[0].statusLabel, 'Còn phần Speaking');
    assert.equal(result[0].canStartSpeaking, false);
    assert.equal(result[0].actionLabel, 'Xem trạng thái Speaking');

    assert.equal(result[1].canStartSpeaking, false);
    assert.equal(result[1].actionLabel, 'Xem trạng thái Speaking');

    assert.equal(result[2].canStartSpeaking, true);
    assert.equal(result[2].actionLabel, 'Làm phần Speaking →');

    assert.equal(result[3].statusLabel, 'Đang chờ chấm');
    assert.equal(result[3].actionLabel, 'Xem trạng thái');

    assert.equal(result[4].statusLabel, 'Chờ công bố kết quả');
    assert.equal(result[4].actionLabel, 'Xem trạng thái');
  });

  test('falls back to code when title is null or blank and builds sitting_id href', () => {
    const result = pendingMockSittings([
      { sitting_id: 'sit/abc', code: 'MOCK-09', title: null, status: 'speaking_pending' },
      { sitting_id: 'sit-xyz', code: 'MOCK-10', title: '   ', status: 'reviewed' },
    ]);
    assert.equal(result[0].title, 'MOCK-09');
    assert.equal(result[0].href, '/mock-exam?sitting=sit%2Fabc');
    assert.equal(result[1].title, 'MOCK-10');
    assert.equal(result[1].href, '/mock-exam?sitting=sit-xyz');
  });

  test('returns [] for empty or non-array payloads', () => {
    assert.deepEqual(pendingMockSittings([]), []);
    assert.deepEqual(pendingMockSittings(null), []);
    assert.deepEqual(pendingMockSittings(undefined), []);
  });
});
