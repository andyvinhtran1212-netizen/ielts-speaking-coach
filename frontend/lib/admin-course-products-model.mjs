// Khoá online trong admin: danh sách và form sửa (mục 347,
// ADMIN-COURSE-PRODUCT-EDIT-1, D-367; ADMINIA-0074 FR-040). Pure helpers over
// G04 `GET /admin/course-products` and `PATCH /admin/course-products/{id}`
// (routers/admin_commerce.py, `ProductPatch`). The page sends only the fields
// that changed, then reloads the product from the server; nothing here keeps
// an optimistic copy.
//
// Rules the server holds (and this module mirrors so a bad value never leaves
// the form):
// * `ProductPatch` writes only the keys sent (`exclude_unset`); an explicit
//   null for a `_NOT_NULL` column is refused with 422 `value_required`.
// * `_product_row` trims strings and stores `features` sorted and de-duplicated,
//   so text is compared after trim and features as a set.
// * `presentation` is written as a whole object: a change of level must carry
//   `author` and `faq` from the loaded product or they are lost.

export const FEATURES = Object.freeze([
  { value: 'speaking', label: 'Speaking' },
  { value: 'writing', label: 'Writing' },
  { value: 'reading', label: 'Reading' },
  { value: 'listening', label: 'Listening' },
  { value: 'grammar', label: 'Ngữ pháp' },
  { value: 'vocabulary', label: 'Từ vựng' },
]);
export const FEATURES_MAX = 6;

// FR-040 labels.
export const STATUSES = Object.freeze([
  { value: 'draft', label: 'Bản nháp' },
  { value: 'coming_soon', label: 'Sắp mở' },
  { value: 'open', label: 'Đang mở đăng ký' },
  { value: 'closed', label: 'Tạm dừng' },
]);
export const KINDS = Object.freeze({ online: 'Khoá online', class: 'Khoá của lớp', repractice: 'Luyện lại' });
export const REVIEW_MODES = Object.freeze({ ai_instant: 'AI trả ngay', teacher_review: 'AI rồi giáo viên duyệt' });

// Columns that are NOT NULL in course_products (admin_commerce.py `_NOT_NULL`).
export const NOT_NULL = Object.freeze(['course_id', 'slug', 'kind', 'title', 'status', 'is_public', 'ai_credits',
  'features', 'review_mode', 'display_order', 'presentation']);

// The fields this page edits, in form order. course_id, slug, kind and
// review_mode stay read-only here (they change URLs or the product's type).
export const EDITABLE = Object.freeze(['title', 'short_title', 'summary', 'status', 'is_public', 'tuition_vnd',
  'access_days', 'ai_credits', 'credit_valid_days', 'features', 'display_order', 'expected_open_on', 'presentation']);

export const LIMITS = Object.freeze({
  title: 120, short_title: 60, summary: 1000, level: 40,
  tuition_max: 2_000_000_000, days_max: 3650, credits_max: 100_000, order_abs: 100_000,
});

const STATUS_LABEL = Object.fromEntries(STATUSES.map((s) => [s.value, s.label]));
const FEATURE_VALUES = new Set(FEATURES.map((f) => f.value));
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function statusLabel(status) {
  return STATUS_LABEL[status] ?? String(status ?? '');
}

export function vnd(amount) {
  return amount === null || amount === undefined ? '' : `${Number(amount).toLocaleString('vi-VN')} đ`;
}

function plural(n, unit) {
  return `${Number(n).toLocaleString('vi-VN')} ${unit}`;
}

/** Table rows for `/admin/courses`, in the server's order (display_order, id). */
export function productRows(items) {
  return (items ?? []).map((p) => ({
    id: String(p.id),
    title: p.title || p.slug || 'Khoá không tên',
    sub: [p.short_title && p.short_title !== p.title ? p.short_title : '', p.slug].filter(Boolean).join(' · '),
    kind: KINDS[p.kind] ?? String(p.kind ?? ''),
    status: statusLabel(p.status),
    statusValue: p.status,
    archived: Boolean(p.archived_at),
    isPublic: Boolean(p.is_public),
    tuition: p.tuition_vnd === null || p.tuition_vnd === undefined ? '—' : vnd(p.tuition_vnd),
    days: p.access_days ? plural(p.access_days, 'ngày') : '—',
    credits: plural(p.ai_credits ?? 0, 'lượt'),
    openOrders: Number(p.open_orders ?? 0),
    activeLearners: Number(p.active_learners ?? 0),
  }));
}

const text = (v) => (v === null || v === undefined ? '' : String(v));

/** The form's string state for one loaded product. */
export function formFromProduct(p) {
  const pres = p?.presentation ?? {};
  return {
    title: text(p?.title),
    short_title: text(p?.short_title),
    summary: text(p?.summary),
    status: text(p?.status) || 'draft',
    is_public: Boolean(p?.is_public),
    tuition_vnd: text(p?.tuition_vnd),
    access_days: text(p?.access_days),
    ai_credits: text(p?.ai_credits ?? 0),
    credit_valid_days: text(p?.credit_valid_days),
    features: [...(p?.features ?? [])],
    display_order: text(p?.display_order ?? 0),
    expected_open_on: text(p?.expected_open_on).slice(0, 10),
    level_from: text(pres.level_from),
    level_to: text(pres.level_to),
  };
}

// '' → null; otherwise an integer or an error. `loose` accepts the thousands
// separators people type for VND ("10.000", "10 000").
function parseInt_(raw, { loose = false, signed = false } = {}) {
  let s = String(raw ?? '').trim();
  if (loose) s = s.replace(/[.,\s]/g, '');
  if (s === '') return { value: null };
  const re = signed ? /^-?\d+$/ : /^\d+$/;
  if (!re.test(s)) return { error: 'phải là số nguyên' };
  return { value: Number(s) };
}

const nullableText = (raw) => {
  const s = String(raw ?? '').trim();
  return s === '' ? null : s;
};

const sameText = (a, b) => (nullableText(a) ?? null) === (nullableText(b) ?? null);

function sameSet(a, b) {
  const x = new Set(a ?? []);
  const y = new Set(b ?? []);
  return x.size === y.size && [...x].every((v) => y.has(v));
}

/**
 * True when the form holds something the loaded product does not. Unlike
 * `buildPatch` it needs no valid values; ticked skills compare as a set, so
 * unticking one and ticking it again is no change.
 */
export function formChanged(product, form) {
  const { features, ...fields } = formFromProduct(product);
  return !sameSet(features, form.features) || Object.keys(fields).some((key) => fields[key] !== form[key]);
}

/**
 * Compare the form with the loaded product and build the PATCH body.
 * → `{ ok: true, body, changes }` (body may be empty) or `{ ok: false, errors }`
 *   where `errors` maps a field to a Vietnamese sentence.
 * `changes` lists `{ field, label, before, after }` for the confirm dialog.
 */
export function buildPatch(product, form) {
  const errors = {};
  const body = {};
  const changes = [];
  const note = (field, label, before, after) => changes.push({ field, label, before, after });

  // title: NOT NULL, trimmed.
  const title = String(form.title ?? '').trim();
  if (!title) errors.title = 'Tên khoá không được để trống.';
  else if (title.length > LIMITS.title) errors.title = `Tên khoá tối đa ${LIMITS.title} ký tự.`;
  else if (title !== String(product.title ?? '').trim()) {
    body.title = title; note('title', 'Tên khoá', product.title ?? '', title);
  }

  // short_title, summary: nullable; empty → null, never "".
  const shortTitle = nullableText(form.short_title);
  if (shortTitle && shortTitle.length > LIMITS.short_title) errors.short_title = `Tên ngắn tối đa ${LIMITS.short_title} ký tự.`;
  else if (!sameText(shortTitle, product.short_title)) {
    body.short_title = shortTitle; note('short_title', 'Tên ngắn', product.short_title ?? '', shortTitle ?? '');
  }
  const summary = nullableText(form.summary);
  if (summary && summary.length > LIMITS.summary) errors.summary = `Mô tả tối đa ${LIMITS.summary} ký tự.`;
  else if (!sameText(summary, product.summary)) {
    body.summary = summary; note('summary', 'Mô tả ngắn', product.summary ?? '', summary ?? '');
  }

  if (!STATUS_LABEL[form.status]) errors.status = 'Chọn một trạng thái.';
  else if (form.status !== product.status) {
    body.status = form.status; note('status', 'Trạng thái', statusLabel(product.status), statusLabel(form.status));
  }

  if (Boolean(form.is_public) !== Boolean(product.is_public)) {
    body.is_public = Boolean(form.is_public);
    note('is_public', 'Hiện trên danh mục công khai', product.is_public ? 'Có' : 'Không', form.is_public ? 'Có' : 'Không');
  }

  const numeric = (field, label, { loose, signed, min, max, required, unit, fmt }) => {
    const parsed = parseInt_(form[field], { loose, signed });
    if (parsed.error) { errors[field] = `${label} ${parsed.error}.`; return; }
    const value = parsed.value;
    if (value === null && required) { errors[field] = `${label} không được để trống.`; return; }
    if (value !== null && (value < min || value > max)) {
      errors[field] = `${label} phải từ ${min.toLocaleString('vi-VN')} đến ${max.toLocaleString('vi-VN')}${unit ? ` ${unit}` : ''}.`;
      return;
    }
    const before = product[field] ?? null;
    if (value !== before) {
      body[field] = value;
      note(field, label, fmt(before), fmt(value));
    }
  };
  const show = (unit) => (v) => (v === null ? '(trống)' : plural(v, unit));
  numeric('tuition_vnd', 'Học phí', { loose: true, min: 1, max: LIMITS.tuition_max, unit: 'đ', fmt: (v) => (v === null ? '(trống)' : vnd(v)) });
  numeric('access_days', 'Thời hạn', { min: 1, max: LIMITS.days_max, unit: 'ngày', fmt: show('ngày') });
  numeric('ai_credits', 'Lượt chấm AI', { required: true, min: 0, max: LIMITS.credits_max, unit: 'lượt', fmt: show('lượt') });
  numeric('credit_valid_days', 'Hạn dùng lượt', { min: 1, max: LIMITS.days_max, unit: 'ngày', fmt: show('ngày') });
  numeric('display_order', 'Thứ tự hiển thị', { signed: true, required: true, min: -LIMITS.order_abs, max: LIMITS.order_abs, fmt: (v) => String(v) });

  const features = [...new Set(form.features ?? [])];
  if (features.some((f) => !FEATURE_VALUES.has(f))) errors.features = 'Có kỹ năng không hợp lệ.';
  else if (features.length > FEATURES_MAX) errors.features = `Chọn tối đa ${FEATURES_MAX} kỹ năng.`;
  else if (featureRemovalBlocked(product, features)) errors.features = featureRemovalBlocked(product, features);
  else if (!sameSet(features, product.features)) {
    const order = FEATURES.map((f) => f.value);
    body.features = order.filter((f) => features.includes(f));
    const names = (list) => FEATURES.filter((f) => (list ?? []).includes(f.value)).map((f) => f.label).join(', ') || '(trống)';
    note('features', 'Kỹ năng', names(product.features), names(body.features));
  }

  const openOn = nullableText(form.expected_open_on);
  if (openOn && (!DATE_RE.test(openOn) || Number.isNaN(Date.parse(`${openOn}T00:00:00Z`)))) {
    errors.expected_open_on = 'Ngày dự kiến mở phải có dạng năm-tháng-ngày.';
  } else if ((openOn ?? null) !== (product.expected_open_on ? String(product.expected_open_on).slice(0, 10) : null)) {
    body.expected_open_on = openOn;
    note('expected_open_on', 'Ngày dự kiến mở', product.expected_open_on ?? '(trống)', openOn ?? '(trống)');
  }

  // presentation: the whole object, carrying author and faq as loaded.
  const pres = product.presentation ?? {};
  const levelFrom = nullableText(form.level_from);
  const levelTo = nullableText(form.level_to);
  if ((levelFrom && levelFrom.length > LIMITS.level) || (levelTo && levelTo.length > LIMITS.level)) {
    errors.level = `Trình độ tối đa ${LIMITS.level} ký tự.`;
  } else if (!sameText(levelFrom, pres.level_from) || !sameText(levelTo, pres.level_to)) {
    body.presentation = { ...pres, level_from: levelFrom, level_to: levelTo };
    const level = (a, b) => [a || '…', b || '…'].join(' → ');
    note('presentation', 'Trình độ', level(pres.level_from, pres.level_to), level(levelFrom, levelTo));
  }

  for (const key of NOT_NULL) {
    if (key in body && body[key] === null) errors[key] = errors[key] ?? 'Trường này không được để trống.';
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, body, changes };
}

/**
 * Quyền học của người đã mua đọc `features` của khoá lúc dùng
 * (services/entitlements.py `build_access` :180, `has_feature_entitlement`
 * :310, writing credit pick :351); bản quyền không chụp riêng kỹ năng. Bỏ một
 * kỹ năng khi khoá có học viên đang học hoặc đơn đang mở sẽ lấy mất quyền đã
 * bán, nên màn này chặn. Thêm kỹ năng vẫn được (áp cho mọi người, có cảnh báo).
 * → câu lỗi, hoặc null khi được phép.
 */
export function featureRemovalBlocked(product, features) {
  const kept = new Set(features ?? []);
  const removed = (product?.features ?? []).filter((f) => !kept.has(f));
  if (!removed.length) return null;
  const orders = Number(product?.open_orders ?? 0);
  const learners = Number(product?.active_learners ?? 0);
  if (orders <= 0 && learners <= 0) return null;
  const names = FEATURES.filter((f) => removed.includes(f.value)).map((f) => f.label).join(', ');
  return `Không bỏ được kỹ năng ${names}: khoá đang có ${learners} học viên đang học và ${orders} đơn đang mở, bỏ kỹ năng sẽ lấy mất quyền họ đã mua.`;
}

/**
 * Warnings for the confirm dialog (Phản biện ĐK3). The dialog is shown for
 * every save; these lines name what goes live and what stays as it was.
 */
export function confirmNotes(product, body) {
  const notes = [];
  const orders = Number(product.open_orders ?? 0);
  const learners = Number(product.active_learners ?? 0);
  const wasOpen = product.status === 'open';
  const willOpen = 'status' in body ? body.status === 'open' : wasOpen;
  if (!wasOpen && 'status' in body && body.status === 'open') {
    notes.push({ kind: 'warning', text: 'Khoá sẽ nhận đơn đăng ký ngay sau khi lưu.' });
  }
  if (wasOpen && 'status' in body && body.status !== 'open') {
    notes.push({ kind: 'warning', text: `Khoá sẽ dừng nhận đơn mới. Hiện có ${orders} đơn đang mở; các đơn này không bị huỷ và vẫn cần xử lý ở trang Đơn đăng ký.` });
  }
  if (!product.is_public && body.is_public === true) {
    notes.push({ kind: 'warning', text: 'Khoá sẽ hiện công khai trên danh mục ngay sau khi lưu.' });
  }
  if (product.is_public && body.is_public === false) {
    notes.push({ kind: 'warning', text: 'Khoá sẽ ẩn khỏi danh mục công khai.' });
  }
  if (['tuition_vnd', 'access_days', 'ai_credits', 'credit_valid_days'].some((k) => k in body)) {
    notes.push({ kind: 'info', text: 'Học phí, thời hạn và lượt mới chỉ áp cho đơn tạo sau khi lưu; đơn đã tạo giữ giá cũ.' });
    if (willOpen || wasOpen) {
      notes.push({ kind: 'info', text: `${orders} đơn đang mở giữ giá, thời hạn và lượt cũ.` });
    }
  }
  if ('features' in body) {
    notes.push({ kind: 'warning', text: `Kỹ năng của khoá áp ngay cho mọi người đang có quyền học khoá này (${learners} học viên đang học), không chỉ đơn mới.` });
  }
  notes.push({ kind: 'info', text: `Hiện có ${orders} đơn đang mở và ${learners} học viên đang học khoá này.` });
  return notes;
}

// What must not have moved since the form was loaded (Phản biện ĐK4). The two
// counts are left out: they change with every order and do not make the
// edit stale.
const STALE_KEYS = ['updated_at', 'archived_at', 'course_id', 'slug', 'kind', 'review_mode', ...EDITABLE];

/** True when the server's current product differs from the one the form was built from. */
export function isStale(loaded, current) {
  if (!loaded || !current) return true;
  return STALE_KEYS.some((k) => JSON.stringify(loaded[k] ?? null) !== JSON.stringify(current[k] ?? null));
}

/** The server's code on an HTTP error thrown by window.api (detail.error_code), or null. */
export function errorCode(caught) {
  const detail = caught && typeof caught === 'object' ? caught.detail : null;
  return detail && typeof detail === 'object' && typeof detail.error_code === 'string' ? detail.error_code : null;
}

// How the server stores a sent value (`_product_row`): trimmed text, sorted
// unique features, presentation without null keys, a date as YYYY-MM-DD.
function stored(key, value) {
  if (value === null || value === undefined) return null;
  if (key === 'features') return [...new Set(value)].sort();
  if (key === 'presentation') {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null && v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
  }
  if (key === 'expected_open_on') return String(value).slice(0, 10);
  if (typeof value === 'string') return value.trim();
  return value;
}

/**
 * After a PATCH whose answer was lost (network error, 5xx): did the server
 * row end up with every value that was sent? Used to tell "saved, the reply
 * was lost" from "not saved" without sending a second PATCH.
 */
export function patchApplied(body, current) {
  if (!current) return false;
  return Object.entries(body ?? {}).every(([key, value]) => JSON.stringify(stored(key, value)) === JSON.stringify(stored(key, current[key])));
}

/** True for an HTTP refusal the server decided (4xx): the write did not happen. */
export function isDefinitiveRefusal(caught) {
  const status = caught && typeof caught === 'object' ? Number(caught.status) : NaN;
  return Number.isFinite(status) && status >= 400 && status < 500;
}
