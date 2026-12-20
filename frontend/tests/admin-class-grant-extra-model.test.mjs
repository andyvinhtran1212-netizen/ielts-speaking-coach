import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CREDIT_METERING_NOTE,
  GRANT_EXTRA_UNCERTAIN_RETRY_MESSAGE,
  activatedRosterMembers,
  buildGrantExtraOutcome,
  grantExtraErrorView,
  skippedReasonLabel,
  validateGrantExtra,
} from '../lib/admin-class-grant-extra-model.mjs';

const COHORT_ID = 'c0000000-0000-4000-8000-000000000001';
const KEY = '11111111-2222-4333-8444-555555555555';
const U1 = '10000000-0000-4000-8000-000000000001';
const U2 = '10000000-0000-4000-8000-000000000002';
const U3 = '10000000-0000-4000-8000-000000000003';

const members = [
  { student_id: 's1', student_code: 'HV01', name: 'Nguyễn An', user_id: U1 },
  { student_id: 's2', student_code: 'HV02', name: 'Trần Bình', user_id: U2 },
  { student_id: 's3', student_code: 'HV03', name: 'Lê Chi', user_id: null },
];

test('activatedRosterMembers keeps only members with a user_id UUID', () => {
  const act = activatedRosterMembers(members);
  assert.deepEqual(act.map((m) => [m.userId, m.name]), [
    [U1, 'Nguyễn An'],
    [U2, 'Trần Bình'],
  ]);
  assert.equal(CREDIT_METERING_NOTE, 'Lượt chỉ bị trừ khi hệ thống bật tính lượt.');
});

test('validateGrantExtra omits user_ids for whole class, includes user_ids for selected, and blocks invalid bounds', () => {
  const ctx = { cohortId: COHORT_ID, cohortName: 'IELTS 6.5', members, requestKey: KEY };

  for (const credits of ['', '0', '-2', '3.5', 'abc', '100001']) {
    assert.equal(
      validateGrantExtra({ mode: 'all', selectedUserIds: [], credits, reason: 'Bù lượt nghỉ lễ' }, ctx).ok,
      false,
      credits,
    );
  }
  assert.equal(
    validateGrantExtra({ mode: 'all', selectedUserIds: [], credits: '5', reason: 'ab' }, ctx).ok,
    false,
  );
  assert.equal(
    validateGrantExtra({ mode: 'selected', selectedUserIds: [], credits: '5', reason: 'Bù lượt' }, ctx).ok,
    false,
  );

  const allCheck = validateGrantExtra(
    { mode: 'all', selectedUserIds: [U1], credits: '10', reason: '  Bù lượt nghỉ lễ  ' },
    ctx,
  );
  assert.equal(allCheck.ok, true);
  assert.equal('user_ids' in allCheck.body, false);
  assert.deepEqual(allCheck.body, {
    cohort_id: COHORT_ID,
    credits: 10,
    reason: 'Bù lượt nghỉ lễ',
    request_key: KEY,
  });
  assert.match(allCheck.confirmText, /2 học viên đã kích hoạt tài khoản/);

  const selectedCheck = validateGrantExtra(
    { mode: 'selected', selectedUserIds: [U2], credits: '15', reason: 'Bù lỗi kỹ thuật' },
    ctx,
  );
  assert.equal(selectedCheck.ok, true);
  assert.deepEqual(selectedCheck.body, {
    cohort_id: COHORT_ID,
    user_ids: [U2],
    credits: 15,
    reason: 'Bù lỗi kỹ thuật',
    request_key: KEY,
  });
  assert.match(selectedCheck.confirmText, /1 học viên đã chọn/);
});

test('grantExtraErrorView classifies uncertain network/503, step-up MFA, cooloff, and 5 GrantExtraRefused + 422 contact', () => {
  assert.deepEqual(grantExtraErrorView(new TypeError('Failed to fetch')), {
    kind: 'uncertain',
    canRetry: true,
    message: GRANT_EXTRA_UNCERTAIN_RETRY_MESSAGE,
  });
  assert.deepEqual(
    grantExtraErrorView({ status: 503, detail: { error_code: 'credits_unavailable', message: 'Chưa cấp được lượt. Vui lòng thử lại.' } }),
    {
      kind: 'uncertain',
      canRetry: true,
      message: GRANT_EXTRA_UNCERTAIN_RETRY_MESSAGE,
    },
  );

  const stepUp = grantExtraErrorView({ status: 403, code: 'step_up_required' });
  assert.equal(stepUp.kind, 'step_up');
  assert.equal(stepUp.canRetry, true);
  assert.match(stepUp.message, /cần xác minh mã hai bước/);

  const cooloff = grantExtraErrorView({
    status: 403,
    code: 'step_up_required',
    reason: 'new_factor_cooloff',
    message: 'Phương thức xác thực 2 bước vừa được thêm hoặc thay đổi. Vui lòng chờ đủ 24 giờ.',
  });
  assert.equal(cooloff.kind, 'cooloff');
  assert.equal(cooloff.canRetry, false);
  assert.equal(cooloff.message, 'Phương thức xác thực 2 bước vừa được thêm hoặc thay đổi. Vui lòng chờ đủ 24 giờ.');

  const refusals = [
    [404, 'cohort_not_found', 'Không tìm thấy lớp.'],
    [404, 'entitlement_not_found', 'Không tìm thấy quyền học này của học viên.'],
    [422, 'not_in_cohort', 'Có học viên không thuộc lớp này.'],
    [422, 'empty_selection', 'Chưa chọn học viên nào. Chọn ít nhất một học viên, hoặc cấp cho cả lớp.'],
    [409, 'request_key_conflict', 'Mã yêu cầu này đã dùng với số lượt hoặc lý do khác. Tải lại trang rồi cấp lại.'],
    [422, 'note_contains_contact', 'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.'],
  ];
  for (const [status, code, message] of refusals) {
    const view = grantExtraErrorView({ status, detail: { error_code: code, message } });
    assert.equal(view.kind, 'refused', String(code));
    assert.equal(view.canRetry, false, String(code));
    assert.equal(view.message, message, String(code));
  }
});

test('buildGrantExtraOutcome maps roster names and Vietnamese skipped labels', () => {
  assert.equal(skippedReasonLabel('no_class_entitlement'), 'Chưa có quyền học của lớp này');
  assert.equal(skippedReasonLabel('not_usable'), 'Quyền học không dùng được (hết hạn/đã thu hồi)');

  const outcome = buildGrantExtraOutcome(
    {
      granted: [{ user_id: U1, entitlement_id: 'e1', balance: 25 }],
      skipped: [
        { user_id: U2, reason: 'no_class_entitlement' },
        { user_id: U3, reason: 'not_usable' },
      ],
    },
    [...members, { student_id: 's4', name: 'Phạm Dũng', user_id: U3 }],
    10,
  );
  assert.equal(outcome.granted[0].name, 'Nguyễn An');
  assert.deepEqual(
    outcome.skipped.map((s) => `${s.name}: ${s.reasonLabel}`),
    [
      'Trần Bình: Chưa có quyền học của lớp này',
      'Phạm Dũng: Quyền học không dùng được (hết hạn/đã thu hồi)',
    ],
  );
});
