// ADMIN-GRANT-ONLINE-COURSE-1 (D-382): pure helpers for the "Cấp khoá online"
// dialog on the learner profile (Khoá và quyền). One learner, one
// POST /admin/entitlements per dialog, with one request_key made when the
// dialog opens. The RPC replays on (request_key, user) alone, so once a send
// has gone out the dialog never lets the inputs change under the same key:
// a different course, length or credit amount needs a new dialog (new key).
import { productTitle } from './admin-practice-grant-model.mjs';
import { learnerErrorMessage } from './learner-error-message.mjs';

export const ONLINE_GRANT_DAYS_MAX = 3650;
export const ONLINE_GRANT_CREDITS_MAX = 100_000;
export const ONLINE_GRANT_REASON_MIN = 3;
export const ONLINE_GRANT_REASON_MAX = 500;
/** Same constant as backend services/credits.py CREDIT_STEP_UP_THRESHOLD (Q13: a constant, not env). */
export const CREDIT_STEP_UP_THRESHOLD = 50;

export const ONLINE_GRANT_UNCERTAIN_COPY =
  'Chưa rõ đã cấp hay chưa. Bấm Gửi lại (cùng mã yêu cầu, không cấp trùng), hoặc đóng hộp để tải lại quyền học.';

const KIND_LABELS = { online: 'online', class: 'lớp', repractice: 'luyện lại' };
const STATUS_LABELS = { draft: 'nháp', coming_soon: 'sắp mở', closed: 'đóng bán' };

// Same rule as backend admin_commerce._refuse_contact (C2-SA-2335). The
// backend's `(?<!\d)` is written as `(?:^|\D)`: a regexp lookbehind needs
// Safari 16.4, under the browser floor (tooling/legacy-browser-scan.mjs).
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const PHONE_RE = /(?:^|\D)(?:\+?84|0)(?:[\s.\-]?\d){8,10}(?!\d)/;

export function containsContact(text) {
  const value = String(text ?? '');
  return EMAIL_RE.test(value) || PHONE_RE.test(value);
}

function vn(n) {
  return Number(n).toLocaleString('vi-VN');
}

/** Every product that is not archived, any kind and any sale status (the backend grants them all). */
export function grantableProducts(products) {
  return (products ?? [])
    .filter((p) => p && p.id && !p.archived_at)
    .map((p) => {
      const kind = String(p.kind ?? '');
      const status = String(p.status ?? '');
      const tags = [KIND_LABELS[kind] || kind, STATUS_LABELS[status]].filter(Boolean).join(', ');
      const title = productTitle(p);
      return {
        id: String(p.id),
        slug: p.slug ? String(p.slug) : null,
        title,
        label: tags ? `${title} (${tags})` : title,
        days: Number.isInteger(p.access_days) && p.access_days > 0 ? p.access_days : null,
        credits: Number.isInteger(p.ai_credits) && p.ai_credits >= 0 ? p.ai_credits : null,
        reviewMode: p.review_mode === 'teacher_review' ? 'teacher_review' : 'ai_instant',
      };
    });
}

/** Days and credits a product suggests when it is picked (the admin can change them before sending). */
export function productDefaults(product) {
  return {
    days: product?.days != null ? String(product.days) : '',
    credits: product?.credits != null ? String(product.credits) : '',
  };
}

/** Active entitlements the learner already holds for this product (matched by product slug). */
export function activeSameProduct(items, product) {
  if (!product?.slug) return 0;
  return (items ?? []).filter((item) =>
    item && item.entitlement_id && item.state === 'active' && item.product_slug === product.slug).length;
}

export function needsStepUp(credits) {
  return Number(credits) > CREDIT_STEP_UP_THRESHOLD;
}

function wholeNumber(text) {
  const value = String(text ?? '').trim();
  return /^\d+$/.test(value) ? Number(value) : null;
}

/**
 * Client check before the confirm step; the server checks everything again.
 * `credits` is always sent (an empty value would make the server ask for MFA).
 */
export function validateOnlineGrant(draft, products, { userId, learnerName = '', requestKey, accessItems = [] } = {}) {
  const product = (products ?? []).find((p) => p.id === draft?.productId);
  if (!product) return { ok: false, error: 'Chọn khoá cần cấp.' };
  const days = wholeNumber(draft?.days);
  if (days === null || days < 1 || days > ONLINE_GRANT_DAYS_MAX) {
    return { ok: false, error: `Số ngày phải là số nguyên từ 1 đến ${vn(ONLINE_GRANT_DAYS_MAX)}.` };
  }
  const credits = wholeNumber(draft?.credits);
  if (credits === null || credits > ONLINE_GRANT_CREDITS_MAX) {
    return { ok: false, error: `Số lượt phải là số nguyên từ 0 đến ${vn(ONLINE_GRANT_CREDITS_MAX)}.` };
  }
  const reason = String(draft?.reason ?? '').trim();
  if (reason.length < ONLINE_GRANT_REASON_MIN) {
    return { ok: false, error: `Lý do cần ít nhất ${ONLINE_GRANT_REASON_MIN} ký tự.` };
  }
  if (reason.length > ONLINE_GRANT_REASON_MAX) {
    return { ok: false, error: `Lý do tối đa ${ONLINE_GRANT_REASON_MAX} ký tự.` };
  }
  if (containsContact(reason)) {
    return { ok: false, error: 'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.' };
  }
  const held = activeSameProduct(accessItems, product);
  const who = learnerName ? ` cho ${learnerName}` : '';
  const lines = [`Cấp “${product.title}”${who}: ${vn(days)} ngày, ${vn(credits)} lượt. Lý do: “${reason}”.`];
  if (held > 0) {
    lines.push(`Học viên đang có ${vn(held)} quyền còn hạn của khoá này. Cấp tiếp thì sẽ có ${vn(held + 1)} quyền, cộng thêm ${vn(credits)} lượt.`);
  }
  lines.push(needsStepUp(credits)
    ? `Trên ${vn(CREDIT_STEP_UP_THRESHOLD)} lượt nên cần nhập mã hai bước trước khi cấp.`
    : `Từ ${vn(CREDIT_STEP_UP_THRESHOLD)} lượt trở xuống không cần mã hai bước.`);
  return {
    ok: true,
    product,
    duplicateCount: held,
    stepUp: needsStepUp(credits),
    confirmText: lines,
    body: {
      user_id: userId,
      product_id: product.id,
      days,
      credits,
      // Sent explicitly: the server compares it on a replay (_same_grant).
      review_mode: product.reviewMode,
      reason,
      request_key: requestKey,
    },
  };
}

/** The server's answer: 'granted', 'replay' (the same key was already applied) or unknown. */
export function onlineGrantOutcome(reply, title, learnerName = '') {
  const who = learnerName ? ` cho ${learnerName}` : '';
  if (reply && reply.entitlement && reply.status === 'granted') {
    return { kind: 'granted', text: `Đã cấp “${title}”${who}.` };
  }
  if (reply && reply.entitlement && reply.status === 'replay') {
    return { kind: 'replay', text: `Đã cấp từ trước: “${title}”${who} (yêu cầu này đã được ghi nhận, không cấp trùng).` };
  }
  return { kind: 'uncertain', text: ONLINE_GRANT_UNCERTAIN_COPY };
}

function serverText(err) {
  const detail = err && typeof err.detail === 'object' && err.detail && !Array.isArray(err.detail) ? err.detail : null;
  const fromDetail = typeof detail?.message === 'string' ? detail.message.trim() : '';
  if (fromDetail) return fromDetail;
  if (typeof err?.detail === 'string' && err.detail.trim()) return err.detail.trim();
  return learnerErrorMessage(err, '') ?? '';
}

/**
 * How a failed send is shown. Inputs stay locked in every case; only a send
 * whose outcome is unknown, or one that waits for MFA, can be sent again with
 * the same key.
 */
export function onlineGrantErrorView(caught) {
  const err = caught && typeof caught === 'object' ? caught : null;
  const detail = err && err.detail && typeof err.detail === 'object' && !Array.isArray(err.detail) ? err.detail : null;
  const status = typeof err?.status === 'number' ? err.status : null;
  const code = (typeof err?.code === 'string' && err.code) || (typeof detail?.code === 'string' && detail.code)
    || (typeof detail?.error_code === 'string' && detail.error_code) || null;
  const reason = (typeof err?.reason === 'string' && err.reason) || (typeof detail?.reason === 'string' && detail.reason) || null;
  const text = serverText(err);
  if (code === 'step_up_required' && reason === 'new_factor_cooloff') {
    return { kind: 'cooloff', canRetry: false, message: text || 'Cần chờ hết thời gian chờ sau khi đổi mã hai bước.' };
  }
  if (code === 'step_up_required') {
    return {
      kind: 'step_up',
      canRetry: true,
      message: 'Chưa cấp: cần xác minh mã hai bước. Bấm Gửi lại để nhập mã (dùng cùng mã yêu cầu, không cấp trùng).',
    };
  }
  if (status !== null && status >= 400 && status < 500) {
    return {
      kind: 'refused',
      canRetry: false,
      message: `${text || `Yêu cầu bị từ chối (HTTP ${status}).`} Muốn sửa thì đóng hộp này rồi mở lại.`,
    };
  }
  return { kind: 'uncertain', canRetry: true, message: text ? `${text} ${ONLINE_GRANT_UNCERTAIN_COPY}` : ONLINE_GRANT_UNCERTAIN_COPY };
}

export const RESUMED_GRANT_COPY =
  'Yêu cầu cấp này đã gửi nhưng chưa rõ kết quả. Gửi lại dùng đúng mã yêu cầu cũ nên không cấp trùng.';
export const DISCARD_GRANT_CONFIRM_LABEL = 'Tôi đã kiểm tra lại: yêu cầu này chưa được cấp, bỏ nó để cấp yêu cầu khác.';

/**
 * A send whose outcome is still unknown (lost answer, 5xx, MFA not done). The
 * tab keeps it, with the same key and body, so the next "Cấp khoá online"
 * reopens it locked instead of a new dialog with a new key. Only the server's
 * answer to that exact key (granted or replay) or a deliberate discard ends it:
 * an access read proves nothing about this request, since it may run before the
 * write commits, or show another grant of the same course.
 */
export function pendingGrant(ready, accessItems) {
  return { ready, baseline: activeSameProduct(accessItems, ready?.product) };
}

/**
 * True when a read shows more active entitlements of that course than when the
 * request was held. Only a hint for the notice: it may be this request or
 * another grant, so it never ends the hold.
 */
export function grantMaybeLanded(pending, accessItems) {
  if (!pending) return false;
  return activeSameProduct(accessItems, pending.ready?.product) > pending.baseline;
}

export function pendingGrantText(pending, accessItems = null) {
  const title = pending?.ready?.product?.title || 'khoá';
  const hint = grantMaybeLanded(pending, accessItems)
    ? ' Đã thấy thêm một quyền của khoá này, nhưng chưa chắc là của yêu cầu đó.'
    : '';
  return `Yêu cầu cấp “${title}” chưa rõ kết quả.${hint} Bấm Cấp khoá online rồi Gửi lại để máy chủ xác nhận đúng yêu cầu đó (cùng mã, không cấp trùng).`;
}

// The held request lives in sessionStorage, per learner, so it survives a
// switch to another profile tab (which unmounts Khoá và quyền) and a reload.
const HOLD_PREFIX = 'aver:admin-online-grant-held:';

export function loadHeldGrant(storage, userId) {
  if (!userId) return null;
  try {
    const raw = storage?.getItem(HOLD_PREFIX + userId);
    if (!raw) return null;
    const value = JSON.parse(raw);
    const body = value?.ready?.body;
    if (!body || typeof body.request_key !== 'string' || body.user_id !== userId || !value.ready.product) return null;
    return { ready: value.ready, baseline: Number(value.baseline) || 0 };
  } catch {
    return null;
  }
}

/** Persists one learner's held request; false when storage is missing or refuses the write. */
export function saveHeldGrant(storage, userId, pending) {
  if (!userId || !storage) return false;
  try {
    if (pending) storage.setItem(HOLD_PREFIX + userId, JSON.stringify(pending));
    else storage.removeItem(HOLD_PREFIX + userId);
    return true;
  } catch {
    return false;
  }
}

// The live held requests of this page, per learner. They outlive an unmount of
// the tab and win over storage, so a storage that cannot be written (or read)
// never loses the key on a profile-tab switch or blocks its release. Storage
// only carries the hold across a reload.
// A tab mounted after a switch sees a release made by the dialog of the
// unmounted one through the listeners.
const liveHeldGrants = new Map();
const heldGrantListeners = new Set();

/**
 * This page's held request for a learner; storage is read only when the page
 * has none yet, and that read is kept, so the same object comes back until the
 * next write (a stable snapshot for useSyncExternalStore).
 */
export function readHeldGrant(storage, userId) {
  if (!userId) return null;
  if (!liveHeldGrants.has(userId)) liveHeldGrants.set(userId, { pending: loadHeldGrant(storage, userId), persisted: true });
  return liveHeldGrants.get(userId).pending;
}

/** Replaces a learner's held request in the page and in storage; returns whether storage took it. */
export function writeHeldGrant(storage, userId, pending) {
  if (!userId) return false;
  const persisted = saveHeldGrant(storage, userId, pending);
  liveHeldGrants.set(userId, { pending: pending ?? null, persisted });
  for (const listener of [...heldGrantListeners]) listener();
  return persisted;
}

/** Calls `listener` after every write of a held request; returns the unsubscribe. */
export function subscribeHeldGrants(listener) {
  heldGrantListeners.add(listener);
  return () => { heldGrantListeners.delete(listener); };
}

/** False when the last write of this learner's held request could not be stored: a reload would lose it. */
export function heldGrantPersisted(userId) {
  return liveHeldGrants.get(userId)?.persisted ?? true;
}

/** Forgets the page's held requests (a fresh page load); for tests. */
export function resetLiveHeldGrants() {
  liveHeldGrants.clear();
}

export const HELD_GRANT_NOT_SAVED_TEXT = 'Trình duyệt không lưu được yêu cầu này: tải lại trang sẽ mất mã yêu cầu, nên đừng tải lại trước khi Gửi lại xong.';
