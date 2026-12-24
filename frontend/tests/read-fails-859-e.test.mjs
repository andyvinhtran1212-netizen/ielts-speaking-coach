import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalizeCodesPayload, quotaLabel } from '../lib/admin-users-model.mjs';

describe('mục 859 Phần E: admin access-codes model preserves null quota and cohort lookup failure', () => {
  it('keeps used=null and remaining=null distinct from genuine 0', () => {
    const [row] = normalizeCodesPayload([
      {
        id: 'c1',
        code: 'AAA-111',
        cohort_id: 'co1',
        cohort_name: null,
        cohort_lookup_failed: true,
        assigned_users: [
          {
            user_id: 'u_fail',
            email: 'fail@example.test',
            quota: { used: null, limit: 5, remaining: null, limit_type: 'per_user_via_code' },
          },
          {
            user_id: 'u_zero',
            email: 'zero@example.test',
            quota: { used: 0, limit: 5, remaining: 5, limit_type: 'per_user_via_code' },
          },
        ],
      },
    ]);

    assert.equal(row.cohort_lookup_failed, true);
    assert.equal(row.cohort_name, null);

    const failQuota = row.assigned_users[0].quota;
    assert.equal(failQuota.used, null);
    assert.equal(failQuota.remaining, null);
    assert.equal(quotaLabel(failQuota), 'Chưa đọc được');

    const zeroQuota = row.assigned_users[1].quota;
    assert.equal(zeroQuota.used, 0);
    assert.equal(zeroQuota.remaining, 5);
    assert.equal(quotaLabel(zeroQuota), '0/5 · còn 5');
  });
});
