// Mục 347 ADMIN-COURSE-PRODUCT-EDIT-1 (D-367): diff, confirm notes and
// staleness rules of the /admin/courses edit form.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  NOT_NULL,
  buildPatch,
  confirmNotes,
  errorCode,
  featureRemovalBlocked,
  formFromProduct,
  isDefinitiveRefusal,
  isStale,
  patchApplied,
  productRows,
} from '../lib/admin-course-products-model.mjs';

const product = (extra = {}) => ({
  id: 'p1',
  course_id: 'c1',
  slug: 'ielts-6-5-online',
  kind: 'online',
  title: 'IELTS 6.5 Online',
  short_title: 'IELTS 6.5',
  summary: 'Khoá bốn kỹ năng.',
  status: 'open',
  is_public: true,
  tuition_vnd: 3_500_000,
  access_days: 90,
  ai_credits: 60,
  credit_valid_days: null,
  features: ['listening', 'speaking', 'writing'],
  review_mode: 'ai_instant',
  display_order: 1,
  expected_open_on: null,
  presentation: {
    level_from: '5.0',
    level_to: '6.5',
    author: { name: 'Andy', bio_line: 'Giáo viên' },
    faq: [{ q: 'Học bao lâu?', a: '90 ngày.' }],
  },
  archived_at: null,
  updated_at: '2026-12-19T03:00:00Z',
  open_orders: 2,
  active_learners: 5,
  ...extra,
});

const edit = (p, change) => buildPatch(p, { ...formFromProduct(p), ...change });

describe('buildPatch', () => {
  it('an untouched form sends nothing', () => {
    const p = product();
    assert.deepEqual(edit(p, {}), { ok: true, body: {}, changes: [] });
  });

  it('sends only the fields that changed', () => {
    const out = edit(product(), { tuition_vnd: '3.900.000', status: 'closed' });
    assert.equal(out.ok, true);
    assert.deepEqual(out.body, { tuition_vnd: 3_900_000, status: 'closed' });
    assert.deepEqual(out.changes.map((c) => c.field).sort(), ['status', 'tuition_vnd']);
  });

  it('ĐK1: a level change sends the whole presentation, author and faq kept', () => {
    const p = product();
    const out = edit(p, { level_to: '7.0' });
    assert.equal(out.ok, true);
    assert.deepEqual(Object.keys(out.body), ['presentation']);
    assert.deepEqual(out.body.presentation, {
      level_from: '5.0', level_to: '7.0', author: p.presentation.author, faq: p.presentation.faq,
    });
  });

  it('ĐK2: text is compared after trim, features as a set', () => {
    const out = edit(product(), { title: '  IELTS 6.5 Online  ', features: ['writing', 'speaking', 'listening', 'writing'] });
    assert.deepEqual(out, { ok: true, body: {}, changes: [] });
    const trimmed = edit(product(), { title: '  IELTS 7.0 Online ' });
    assert.deepEqual(trimmed.body, { title: 'IELTS 7.0 Online' });
  });

  it('ĐK2: an emptied nullable field sends null, never ""', () => {
    const out = edit(product(), { short_title: '   ', summary: '', tuition_vnd: '', access_days: '' });
    assert.equal(out.ok, true);
    assert.deepEqual(out.body, { short_title: null, summary: null, tuition_vnd: null, access_days: null });
    for (const v of Object.values(out.body)) assert.notEqual(v, '');
  });

  it('ĐK2: never sends null for a NOT NULL column', () => {
    const out = edit(product(), { title: ' ', ai_credits: '', display_order: '' });
    assert.equal(out.ok, false);
    assert.deepEqual(Object.keys(out.errors).sort(), ['ai_credits', 'display_order', 'title']);
    // And a valid edit never carries null under a NOT NULL key.
    const ok = edit(product({ open_orders: 0, active_learners: 0 }), { short_title: '', features: [], ai_credits: '0' });
    for (const key of NOT_NULL) if (key in ok.body) assert.notEqual(ok.body[key], null, key);
    assert.deepEqual(ok.body.features, []);
  });

  it('checks the server limits: tuition > 0, days 1–3650, features ≤ 6 from the Feature set', () => {
    assert.ok(edit(product(), { tuition_vnd: '0' }).errors.tuition_vnd);
    assert.ok(edit(product(), { tuition_vnd: '-5' }).errors.tuition_vnd);
    assert.ok(edit(product(), { access_days: '0' }).errors.access_days);
    assert.ok(edit(product(), { access_days: '3651' }).errors.access_days);
    assert.equal(edit(product(), { access_days: '3650' }).ok, true);
    assert.ok(edit(product(), { credit_valid_days: '1.5' }).errors.credit_valid_days);
    assert.ok(edit(product(), { features: ['speaking', 'maths'] }).errors.features);
    assert.ok(edit(product(), { display_order: '100001' }).errors.display_order);
    assert.deepEqual(edit(product(), { display_order: '-3' }).body, { display_order: -3 });
    assert.ok(edit(product(), { expected_open_on: '20/12/2026' }).errors.expected_open_on);
    assert.deepEqual(edit(product(), { expected_open_on: '2027-01-05' }).body, { expected_open_on: '2027-01-05' });
  });

  it('features are sent in a fixed order', () => {
    const out = edit(product({ open_orders: 0, active_learners: 0 }), { features: ['writing', 'grammar', 'speaking'] });
    assert.deepEqual(out.body.features, ['speaking', 'writing', 'grammar']);
  });
});

describe('feature removal (learners read the course features live)', () => {
  it('blocks removing a sold skill while the course has learners or open orders', () => {
    const out = edit(product(), { features: ['speaking', 'writing'] });
    assert.equal(out.ok, false);
    assert.match(out.errors.features, /Không bỏ được kỹ năng Listening: khoá đang có 5 học viên đang học và 2 đơn đang mở/);
    // Only open orders, no learner yet: still blocked, nothing to send.
    const ordersOnly = edit(product({ active_learners: 0 }), { features: ['speaking', 'writing'] });
    assert.equal(ordersOnly.ok, false);
    assert.equal(ordersOnly.body, undefined);
    assert.match(ordersOnly.errors.features, /0 học viên đang học và 2 đơn đang mở/);
    assert.match(featureRemovalBlocked(product({ active_learners: 0 }), []), /2 đơn đang mở/);
    assert.match(featureRemovalBlocked(product({ open_orders: 0 }), ['speaking']), /5 học viên/);
  });

  it('allows adding a skill, and removing one when nobody holds or is buying the course', () => {
    assert.deepEqual(edit(product(), { features: ['listening', 'speaking', 'writing', 'grammar'] }).body,
      { features: ['speaking', 'writing', 'listening', 'grammar'] });
    assert.equal(featureRemovalBlocked(product({ open_orders: 0, active_learners: 0 }), []), null);
  });

  it('the confirm dialog says a skill change reaches current learners, and no longer claims rights are unchanged', () => {
    const notes = confirmNotes(product(), { features: ['speaking', 'writing', 'listening', 'grammar'] }).map((n) => n.text).join('\n');
    assert.match(notes, /áp ngay cho mọi người đang có quyền học khoá này \(5 học viên đang học\)/);
    assert.doesNotMatch(notes, /quyền học đã cấp không đổi/);
  });
});

describe('confirmNotes', () => {
  const texts = (p, body) => confirmNotes(p, body).map((n) => n.text).join('\n');

  it('ĐK3: leaving open names the open orders', () => {
    assert.match(texts(product(), { status: 'closed' }), /dừng nhận đơn mới\. Hiện có 2 đơn đang mở/);
  });

  it('opening and going public say it goes live', () => {
    const p = product({ status: 'draft', is_public: false });
    const all = texts(p, { status: 'open', is_public: true });
    assert.match(all, /nhận đơn đăng ký ngay/);
    assert.match(all, /hiện công khai/);
  });

  it('ĐK3: a price change on an open course says open orders keep the old price', () => {
    const all = texts(product(), { tuition_vnd: 4_000_000 });
    assert.match(all, /đơn đã tạo giữ giá cũ/);
    assert.match(all, /2 đơn đang mở giữ giá/);
  });
});

describe('isStale (ĐK4)', () => {
  it('ignores the two counts but not an edit by someone else', () => {
    const p = product();
    assert.equal(isStale(p, product({ open_orders: 9, active_learners: 1 })), false);
    assert.equal(isStale(p, product({ tuition_vnd: 1 })), true);
    assert.equal(isStale(p, product({ updated_at: '2026-12-20T00:00:00Z' })), true);
    assert.equal(isStale(p, product({ archived_at: '2026-12-20T00:00:00Z' })), true);
    assert.equal(isStale(p, null), true);
  });
});

describe('productRows and errorCode', () => {
  it('shows the server counts and archive state', () => {
    const [row] = productRows([product({ archived_at: '2026-12-01T00:00:00Z', tuition_vnd: null })]);
    assert.equal(row.openOrders, 2);
    assert.equal(row.activeLearners, 5);
    assert.equal(row.archived, true);
    assert.equal(row.tuition, '—');
    assert.equal(row.status, 'Đang mở đăng ký');
  });

  it('reads detail.error_code from a window.api error', () => {
    const e = Object.assign(new Error('Sản phẩm đã lưu trữ, không sửa được.'), {
      status: 409, detail: { error_code: 'product_archived', message: 'x' },
    });
    assert.equal(errorCode(e), 'product_archived');
    assert.equal(errorCode(new Error('x')), null);
  });
});

describe('patchApplied / isDefinitiveRefusal (reply lost after PATCH)', () => {
  it('matches the stored form of every sent value', () => {
    const p = product();
    const body = { title: ' IELTS 7 ', features: ['writing', 'speaking', 'writing'], tuition_vnd: 4_000_000,
      presentation: { ...p.presentation, level_to: '7.0', level_from: null } };
    const stored = product({ title: 'IELTS 7', features: ['speaking', 'writing'], tuition_vnd: 4_000_000,
      presentation: { level_to: '7.0', author: p.presentation.author, faq: p.presentation.faq } });
    assert.equal(patchApplied(body, stored), true);
    assert.equal(patchApplied(body, product()), false);
    assert.equal(patchApplied({ short_title: null }, product({ short_title: null })), true);
    assert.equal(patchApplied({ expected_open_on: '2027-01-05' }, product({ expected_open_on: '2027-01-05' })), true);
    assert.equal(patchApplied(body, null), false);
  });

  it('only a 4xx is a definitive refusal', () => {
    assert.equal(isDefinitiveRefusal({ status: 422 }), true);
    assert.equal(isDefinitiveRefusal({ status: 409 }), true);
    assert.equal(isDefinitiveRefusal({ status: 503 }), false);
    assert.equal(isDefinitiveRefusal(new TypeError('Failed to fetch')), false);
  });
});
