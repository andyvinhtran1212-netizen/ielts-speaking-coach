// ADMIN-GRANT-ONLINE-COURSE-1 (D-382): the "Cấp khoá online" dialog model.
// Behaviour test of the pure model (TESTPOLICY-0057).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CREDIT_STEP_UP_THRESHOLD,
  ONLINE_GRANT_UNCERTAIN_COPY,
  activeSameProduct,
  containsContact,
  grantableProducts,
  onlineGrantErrorView,
  onlineGrantOutcome,
  productDefaults,
  validateOnlineGrant,
  pendingGrant,
  pendingGrantText,
  grantMaybeLanded,
  loadHeldGrant,
  saveHeldGrant,
  readHeldGrant,
  writeHeldGrant,
  heldGrantPersisted,
  resetLiveHeldGrants,
} from '../lib/admin-online-grant-model.mjs';

const UID = '10000000-0000-4000-8000-000000000001';
const KEY = 'aaaaaaaa-0000-4000-8000-000000000001';
const P1 = 'p1000000-0000-4000-8000-000000000001';
const wire = [
  { id: P1, course_id: 'c1', slug: 'ielts-65', kind: 'online', title: 'IELTS 6.5 online', short_title: 'IELTS 6.5',
    status: 'open', access_days: 90, ai_credits: 40, review_mode: 'ai_instant', archived_at: null },
  { id: 'p2', course_id: 'c2', slug: 'lop-toi', kind: 'class', title: 'Lớp tối', status: 'closed', access_days: 60,
    ai_credits: null, review_mode: 'teacher_review', archived_at: null },
  { id: 'p3', course_id: 'c3', slug: 'cu', kind: 'online', title: 'Khoá cũ', status: 'closed', access_days: 30,
    ai_credits: 10, review_mode: 'ai_instant', archived_at: '2026-11-01T00:00:00Z' },
  { id: 'p4', course_id: 'c4', slug: 'luyen', kind: 'repractice', title: 'Luyện lại', status: 'draft', access_days: null,
    ai_credits: 5, review_mode: null, archived_at: null },
];
const products = grantableProducts(wire);
const draft = (over = {}) => ({ productId: P1, days: '90', credits: '40', reason: 'Học viên chuyển khoản tay', ...over });
const opts = (over = {}) => ({ userId: UID, learnerName: 'Nguyễn Minh Anh', requestKey: KEY, accessItems: [], ...over });

describe('grantableProducts', () => {
  test('every kind and sale status, archived left out, with kind/status in the label', () => {
    assert.deepEqual(products.map((p) => p.id), [P1, 'p2', 'p4']);
    assert.equal(products[0].label, 'IELTS 6.5 (online)');
    assert.equal(products[1].label, 'Lớp tối (lớp, đóng bán)');
    assert.equal(products[2].label, 'Luyện lại (luyện lại, nháp)');
    assert.equal(products[1].reviewMode, 'teacher_review');
    assert.equal(products[2].reviewMode, 'ai_instant');
  });

  test('picking a product suggests its days and credits; missing values stay empty', () => {
    assert.deepEqual(productDefaults(products[0]), { days: '90', credits: '40' });
    assert.deepEqual(productDefaults(products[1]), { days: '60', credits: '' });
    assert.deepEqual(productDefaults(null), { days: '', credits: '' });
  });
});

describe('validateOnlineGrant', () => {
  test('a valid draft builds the exact POST /admin/entitlements body, credits always sent', () => {
    const out = validateOnlineGrant(draft({ credits: '0' }), products, opts());
    assert.equal(out.ok, true);
    assert.deepEqual(out.body, {
      user_id: UID, product_id: P1, days: 90, credits: 0, review_mode: 'ai_instant',
      reason: 'Học viên chuyển khoản tay', request_key: KEY,
    });
    assert.equal(out.duplicateCount, 0);
    assert.equal(out.stepUp, false);
    assert.equal(out.confirmText[0], 'Cấp “IELTS 6.5” cho Nguyễn Minh Anh: 90 ngày, 0 lượt. Lý do: “Học viên chuyển khoản tay”.');
  });

  test('the same dialog key is in every body built from it; another key gives another body', () => {
    const a = validateOnlineGrant(draft(), products, opts());
    const b = validateOnlineGrant(draft(), products, opts());
    const c = validateOnlineGrant(draft(), products, opts({ requestKey: 'bbbbbbbb-0000-4000-8000-000000000002' }));
    assert.equal(a.body.request_key, KEY);
    assert.equal(b.body.request_key, KEY);
    assert.equal(c.body.request_key, 'bbbbbbbb-0000-4000-8000-000000000002');
  });

  for (const [name, over, error] of [
    ['no course', { productId: '' }, 'Chọn khoá cần cấp.'],
    ['archived course id', { productId: 'p3' }, 'Chọn khoá cần cấp.'],
    ['empty days', { days: '' }, 'Số ngày phải là số nguyên từ 1 đến 3.650.'],
    ['zero days', { days: '0' }, 'Số ngày phải là số nguyên từ 1 đến 3.650.'],
    ['decimal days', { days: '1.5' }, 'Số ngày phải là số nguyên từ 1 đến 3.650.'],
    ['days over max', { days: '3651' }, 'Số ngày phải là số nguyên từ 1 đến 3.650.'],
    ['empty credits', { credits: '' }, 'Số lượt phải là số nguyên từ 0 đến 100.000.'],
    ['negative credits', { credits: '-1' }, 'Số lượt phải là số nguyên từ 0 đến 100.000.'],
    ['credits over max', { credits: '100001' }, 'Số lượt phải là số nguyên từ 0 đến 100.000.'],
    ['short reason', { reason: ' ab ' }, 'Lý do cần ít nhất 3 ký tự.'],
    ['email in reason', { reason: 'Theo thư an.nguyen@example.com' }, 'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.'],
    ['phone in reason', { reason: 'Gọi 0912 345 678 xác nhận' }, 'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.'],
    ['+84 phone in reason', { reason: 'Zalo +84912345678' }, 'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.'],
  ]) {
    test(`refuses ${name}`, () => {
      assert.deepEqual(validateOnlineGrant(draft(over), products, opts()), { ok: false, error });
    });
  }

  test('a phone number at the start, after a letter, or after punctuation is caught; one glued to more digits is not', () => {
    assert.equal(containsContact('0912345678 gọi lại'), true);
    assert.equal(containsContact('SĐT:0912.345.678'), true);
    assert.equal(containsContact('mã 10912345678'), false);
  });

  test('an order code or a short number is not taken for a phone number', () => {
    assert.equal(containsContact('Đơn AVER-20261220-0042, chuyển khoản 2.990.000 đ'), false);
    assert.equal(validateOnlineGrant(draft({ reason: 'Đơn AVER-20261220-0042' }), products, opts()).ok, true);
  });

  test('an active entitlement of the same course: warns that there will be 2, plus N credits (condition 3)', () => {
    const accessItems = [
      { entitlement_id: 'e1', product_slug: 'ielts-65', state: 'active' },
      { entitlement_id: 'e0', product_slug: 'ielts-65', state: 'expired' },
      { entitlement_id: 'e9', product_slug: 'lop-toi', state: 'active' },
      { entitlement_id: null, product_slug: 'ielts-65', state: 'active' },
    ];
    assert.equal(activeSameProduct(accessItems, products[0]), 1);
    const out = validateOnlineGrant(draft(), products, opts({ accessItems }));
    assert.equal(out.ok, true);
    assert.equal(out.duplicateCount, 1);
    assert.ok(out.confirmText.includes('Học viên đang có 1 quyền còn hạn của khoá này. Cấp tiếp thì sẽ có 2 quyền, cộng thêm 40 lượt.'));
  });

  test('the confirm names the MFA threshold on both sides of it (condition 4)', () => {
    assert.equal(CREDIT_STEP_UP_THRESHOLD, 50);
    const at = validateOnlineGrant(draft({ credits: '50' }), products, opts());
    assert.equal(at.stepUp, false);
    assert.ok(at.confirmText.includes('Từ 50 lượt trở xuống không cần mã hai bước.'));
    const over = validateOnlineGrant(draft({ credits: '51' }), products, opts());
    assert.equal(over.stepUp, true);
    assert.ok(over.confirmText.includes('Trên 50 lượt nên cần nhập mã hai bước trước khi cấp.'));
  });
});

describe('onlineGrantOutcome', () => {
  test('granted, replay shown as "Đã cấp từ trước" (condition 2), anything else is unknown', () => {
    assert.deepEqual(onlineGrantOutcome({ status: 'granted', entitlement: { id: 'e' } }, 'IELTS 6.5', 'An'),
      { kind: 'granted', text: 'Đã cấp “IELTS 6.5” cho An.' });
    const replay = onlineGrantOutcome({ status: 'replay', entitlement: { id: 'e' } }, 'IELTS 6.5', 'An');
    assert.equal(replay.kind, 'replay');
    assert.match(replay.text, /^Đã cấp từ trước: “IELTS 6\.5” cho An/);
    assert.deepEqual(onlineGrantOutcome({ status: 'granted' }, 'IELTS 6.5'), { kind: 'uncertain', text: ONLINE_GRANT_UNCERTAIN_COPY });
    assert.deepEqual(onlineGrantOutcome(null, 'IELTS 6.5'), { kind: 'uncertain', text: ONLINE_GRANT_UNCERTAIN_COPY });
  });
});

describe('onlineGrantErrorView', () => {
  const httpError = (status, code, message, extra = {}) =>
    Object.assign(new Error(message), { status, code, detail: { code, message, ...extra }, ...extra });

  test('409 and 422 show the server sentence and cannot be resent', () => {
    const conflict = onlineGrantErrorView(httpError(409, 'request_key_conflict',
      'Mã yêu cầu này đã dùng cho một thao tác khác. Tải lại trang rồi làm lại.'));
    assert.equal(conflict.kind, 'refused');
    assert.equal(conflict.canRetry, false);
    assert.equal(conflict.message,
      'Mã yêu cầu này đã dùng cho một thao tác khác. Tải lại trang rồi làm lại. Muốn sửa thì đóng hộp này rồi mở lại.');
    const contact = onlineGrantErrorView(httpError(422, 'note_contains_contact',
      'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.'));
    assert.equal(contact.canRetry, false);
    assert.match(contact.message, /^Lý do không được chứa email hay số điện thoại\./);
  });

  test('503 shows the server sentence and offers Gửi lại with the same key', () => {
    const view = onlineGrantErrorView(httpError(503, 'admin_unavailable', 'Chưa lưu được. Vui lòng thử lại.'));
    assert.equal(view.kind, 'uncertain');
    assert.equal(view.canRetry, true);
    assert.equal(view.message, `Chưa lưu được. Vui lòng thử lại. ${ONLINE_GRANT_UNCERTAIN_COPY}`);
  });

  test('a lost answer (network) is unknown and can be resent', () => {
    const view = onlineGrantErrorView(new TypeError('Failed to fetch'));
    assert.equal(view.kind, 'uncertain');
    assert.equal(view.canRetry, true);
    assert.ok(view.message.endsWith(ONLINE_GRANT_UNCERTAIN_COPY));
  });

  test('step-up waits for MFA and can be resent; the cool-off after a new factor cannot', () => {
    const step = onlineGrantErrorView(httpError(403, 'step_up_required', 'Cần xác minh'));
    assert.equal(step.kind, 'step_up');
    assert.equal(step.canRetry, true);
    const cool = onlineGrantErrorView(httpError(403, 'step_up_required', 'Chờ 10 phút sau khi đổi mã.', { reason: 'new_factor_cooloff' }));
    assert.equal(cool.kind, 'cooloff');
    assert.equal(cool.canRetry, false);
    assert.equal(cool.message, 'Chờ 10 phút sau khi đổi mã.');
  });
});

describe('a grant whose outcome is unknown', () => {
  const ready = validateOnlineGrant(draft(), products, opts());
  const held = [{ entitlement_id: 'e1', product_slug: 'ielts-65', state: 'active' }];

  test('is held against how many entitlements of that course were active', () => {
    assert.equal(pendingGrant(ready, []).baseline, 0);
    assert.equal(pendingGrant(ready, held).baseline, 1);
    assert.equal(pendingGrant(ready, held).ready.body.request_key, KEY);
  });

  test('another active entitlement of that course is only a hint, never proof for this request', () => {
    const pending = pendingGrant(ready, []);
    assert.equal(grantMaybeLanded(pending, []), false);
    assert.equal(grantMaybeLanded(pending, [{ entitlement_id: 'e9', product_slug: 'lop-toi', state: 'active' }]), false);
    assert.equal(grantMaybeLanded(pending, held), true);
    assert.equal(grantMaybeLanded(pendingGrant(ready, held), held), false);
  });

  test('the tab notice names the course and asks for a same-key resend; the hint never says it landed', () => {
    const pending = pendingGrant(ready, []);
    assert.equal(pendingGrantText(pending, []),
      'Yêu cầu cấp “IELTS 6.5” chưa rõ kết quả. Bấm Cấp khoá online rồi Gửi lại để máy chủ xác nhận đúng yêu cầu đó (cùng mã, không cấp trùng).');
    assert.match(pendingGrantText(pending, held), /Đã thấy thêm một quyền của khoá này, nhưng chưa chắc là của yêu cầu đó\./);
  });
});

describe('held request storage', () => {
  const memory = () => {
    const map = new Map();
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
  };
  const ready = validateOnlineGrant(draft(), products, opts());

  test('round-trips per learner and is removed on release', () => {
    const storage = memory();
    const pending = pendingGrant(ready, []);
    saveHeldGrant(storage, UID, pending);
    assert.deepEqual(loadHeldGrant(storage, UID), pending);
    assert.equal(loadHeldGrant(storage, 'other-user'), null);
    saveHeldGrant(storage, UID, null);
    assert.equal(loadHeldGrant(storage, UID), null);
  });

  test('broken or foreign values and a failing storage read as nothing held', () => {
    const storage = memory();
    storage.setItem(`aver:admin-online-grant-held:${UID}`, '{not json');
    assert.equal(loadHeldGrant(storage, UID), null);
    storage.setItem(`aver:admin-online-grant-held:${UID}`, JSON.stringify({ ready: { ...ready, body: { ...ready.body, user_id: 'someone-else' } } }));
    assert.equal(loadHeldGrant(storage, UID), null);
    const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('full'); }, removeItem() {} };
    assert.equal(loadHeldGrant(throwing, UID), null);
    assert.doesNotThrow(() => saveHeldGrant(throwing, UID, pendingGrant(ready, [])));
  });

  test('the page keeps the held request when storage refuses it, wins over storage, and can release it', () => {
    resetLiveHeldGrants();
    const refusing = { getItem: () => null, setItem() { throw new Error('full'); }, removeItem() { throw new Error('denied'); } };
    const held = pendingGrant(ready, []);
    assert.equal(saveHeldGrant(refusing, UID, held), false);
    assert.equal(writeHeldGrant(refusing, UID, held), false);
    assert.deepEqual(readHeldGrant(refusing, UID), held);
    assert.equal(heldGrantPersisted(UID), false);
    assert.equal(readHeldGrant(refusing, 'other-user'), null);
    assert.equal(heldGrantPersisted('other-user'), true);
    writeHeldGrant(refusing, UID, null);
    assert.equal(readHeldGrant(refusing, UID), null);
    resetLiveHeldGrants();
  });
});
