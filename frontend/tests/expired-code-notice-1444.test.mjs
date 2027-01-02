import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  expiredCodeLockCopy,
  expiredScopeDateVi,
} from '../lib/speaking-copy.mjs';
import {
  courseTimeLine,
  normalizeMyCourses,
} from '../lib/account-model.mjs';
import {
  SpeakingSubmissionController,
} from '../public/js/speaking-submission-controller.mjs';

describe('expired-code-notice-1444', () => {
  test('expiredScopeDateVi picks latest valid ISO date across requested scopes and formats DD/MM/YYYY', () => {
    assert.equal(expiredScopeDateVi(null, ['practice_part']), null);
    assert.equal(expiredScopeDateVi({ expired_scopes: {} }, ['practice_part']), null);
    assert.equal(
      expiredScopeDateVi(
        { expired_scopes: { practice_single: '2027-06-01', practice_part: '2027-06-12', writing: '2027-09-01' } },
        ['practice_single', 'practice_part'],
      ),
      '12/06/2027',
    );
    assert.equal(
      expiredScopeDateVi({ expired_scopes: { practice_part: '2027-06-12' } }, ['writing']),
      null,
    );
    assert.equal(
      expiredScopeDateVi({ expired_scopes: { writing: 'not-a-date' } }, ['writing']),
      null,
    );

    const copy = expiredCodeLockCopy('12/06/2027');
    assert.equal(copy.title, 'Mã kích hoạt của bạn đã hết hạn');
    assert.equal(copy.body, 'Mã hết hạn ngày 12/06/2027 nên phần này đang khoá. Liên hệ giáo viên để nhận mã mới.');
    assert.equal(copy.primaryLabel, 'Nhập mã mới');
    assert.equal(copy.secondaryLabel, 'Khoá học và lượt AI');
  });

  test('speaking-submission-controller does not append duplicate teacher sentence on 403', async () => {
    const expiredMsg = 'Mã kích hoạt của bạn đã hết hạn ngày 12/06/2027. Liên hệ giáo viên để nhận mã mới.';
    const plainMsg = 'Tài khoản không có quyền sử dụng Speaking';

    const makeController = (detail) => new SpeakingSubmissionController({
      upload: async () => {
        const err = new Error(detail);
        err.status = 403;
        err.detail = detail;
        throw err;
      },
      getSession: async () => ({ responses: [], submission_retry_safe: true }),
    });

    const c1 = makeController(expiredMsg);
    await assert.rejects(
      () => c1.submit({ sessionId: 's1', questionId: 'q1', blob: new Blob(['audio'], { type: 'audio/webm' }) }),
      (err) => err.code === 'access_lost' && err.message === expiredMsg,
    );

    const c2 = makeController(plainMsg);
    await assert.rejects(
      () => c2.submit({ sessionId: 's1', questionId: 'q1', blob: new Blob(['audio'], { type: 'audio/webm' }) }),
      (err) => err.code === 'access_lost' && err.message === `${plainMsg} Hãy liên hệ giáo viên hoặc kiểm tra mã kích hoạt.`,
    );
  });

  test('account-model renders expired legacy_access_code as "Mã kích hoạt · Speaking + Writing" with VN expiry date and no renew', () => {
    const normalized = normalizeMyCourses({
      items: [{
        course_code: null,
        product_slug: null,
        title: null,
        short_title: null,
        kind: null,
        source: 'legacy_access_code',
        state: 'expired',
        starts_at: null,
        expires_at: '2027-06-11T17:30:00Z',
        days_left: 0,
        review_mode: null,
        features: ['speaking', 'writing'],
        can_renew: false,
        renew_order_code: null,
        credits: null,
      }],
      credits: { total: 0, by_kind: { online: 0, class: 0 } },
    });
    assert.ok(normalized);
    assert.equal(normalized.online.length, 0);
    assert.equal(normalized.classes.length, 1);
    const row = normalized.classes[0];
    assert.equal(row.title, 'Mã kích hoạt · Speaking + Writing');
    assert.equal(row.canRenew, false);
    assert.equal(courseTimeLine(row), 'Đã hết hạn ngày 12/06/2027');
  });
});
