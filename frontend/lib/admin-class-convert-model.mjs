// LEGACY-CLASS-CONVERT-1 (mục 642 · D-770, G09-T43):
// Pure helpers for converting a legacy-code class to credit metering.

export const CONVERT_CREDITS_MIN = 1;
export const CONVERT_CREDITS_MAX = 100_000;

export const CONVERT_NO_ACCOUNT_LABEL = 'chưa có tài khoản — cấp sau khi bạn ấy kích hoạt';
export const CONVERT_UNCERTAIN_RETRY_MESSAGE =
  'Chưa rõ đã cấp chưa, bấm Gửi lại (không cấp trùng)';
export const CONVERT_EFFECT_NOTE =
  'Sau khi cấp, bài của các bạn này bắt đầu được tính lượt';
export const CONVERT_ROSTER_CHANGED_MESSAGE =
  'Danh sách học viên của lớp vừa đổi. Xem lại danh sách và số người sẽ cấp rồi bấm Tiếp tục. Chưa cấp lượt cho ai.';
export const CONVERT_RECHECK_FAILED_MESSAGE =
  'Chưa đọc lại được danh sách lớp nên chưa cấp lượt cho ai. Kiểm tra mạng rồi bấm Xác nhận cấp lượt lần nữa.';
export const CONVERT_ALREADY_METERED_EMPTY = 'Lớp này đã đo lượt';

export const CONVERT_STATE_LABELS = Object.freeze({
  to_convert: 'Sẽ cấp',
  already_metered: 'Đã đo lượt',
  no_account: CONVERT_NO_ACCOUNT_LABEL,
});

export const CONVERT_SKIPPED_REASON_LABELS = Object.freeze({
  already_metered: 'Đã đo lượt',
  no_account: CONVERT_NO_ACCOUNT_LABEL,
});

const KNOWN_REFUSAL_CODES = new Set([
  'cohort_not_found',
  'cohort_archived',
  'cohort_has_no_course',
  'no_class_product',
  'product_ambiguous',
  'product_invalid',
  'request_key_conflict',
]);

const KNOWN_REFUSAL_MESSAGES = new Set([
  'Không tìm thấy lớp.',
  'Lớp đã lưu trữ, không chuyển được.',
  'Lớp chưa gắn khoá học, chưa chuyển sang tính lượt được.',
  'Khoá của lớp chưa có sản phẩm loại lớp. Tạo sản phẩm ở trang Khoá học trước.',
  'Khoá của lớp có nhiều sản phẩm loại lớp: chọn một sản phẩm.',
  'Sản phẩm này không phải sản phẩm lớp của khoá, hoặc đã lưu trữ.',
  'Mã yêu cầu này đã dùng cho một lần chuyển lớp khác. Tải lại trang rồi làm lại.',
]);

export function convertStateLabel(state) {
  return CONVERT_STATE_LABELS[String(state ?? '')] || String(state ?? 'Không rõ');
}

export function convertSkippedReasonLabel(reason) {
  return CONVERT_SKIPPED_REASON_LABELS[String(reason ?? '')] || String(reason ?? 'Bỏ qua');
}

export function convertCountsLine(counts) {
  const toConvert = Number(counts?.to_convert || 0).toLocaleString('vi-VN');
  const alreadyMetered = Number(counts?.already_metered || 0).toLocaleString('vi-VN');
  const noAccount = Number(counts?.no_account || 0).toLocaleString('vi-VN');
  return `Sẽ cấp ${toConvert} · đã đo lượt ${alreadyMetered} · chưa có tài khoản ${noAccount}`;
}

export function convertBannerLine(toConvertCount) {
  return `Lớp này còn ${Number(toConvertCount || 0).toLocaleString('vi-VN')} học viên dùng mã cũ, chưa tính lượt`;
}

function toConvertIds(preview) {
  const members = Array.isArray(preview?.members) ? preview.members : [];
  return members
    .filter((member) => member?.state === 'to_convert')
    .map((member) => String(member.user_id ?? '').trim().toLowerCase())
    .sort();
}

/** True when both previews would convert exactly the same people. */
export function sameConvertAudience(before, after) {
  const a = toConvertIds(before);
  const b = toConvertIds(after);
  return Number(before?.counts?.to_convert || 0) === Number(after?.counts?.to_convert || 0)
    && a.length === b.length
    && a.every((id, index) => id === b[index]);
}

/**
 * Validates positive integer credits (1..100,000; empty or 0 disables confirm)
 * and product selection when preview.product is null with multiple products.
 */
export function validateConvertDraft(draft, { preview, cohortId, requestKey }) {
  const toConvert = Number(preview?.counts?.to_convert || 0);
  if (toConvert <= 0) {
    return { ok: false, error: CONVERT_ALREADY_METERED_EMPTY };
  }
  const products = Array.isArray(preview?.products) ? preview.products : [];
  const resolvedProductId =
    preview?.product?.id
    || (draft?.productId ? String(draft.productId).trim() : '')
    || (products.length === 1 ? products[0].id : '');
  if (!resolvedProductId) {
    return {
      ok: false,
      error: products.length > 1
        ? 'Khoá của lớp có nhiều sản phẩm loại lớp: chọn một sản phẩm.'
        : 'Khoá của lớp chưa có sản phẩm loại lớp. Tạo sản phẩm ở trang Khoá học trước.',
    };
  }
  const creditsText = String(draft?.credits ?? '').trim();
  if (!/^\d+$/.test(creditsText)) {
    return {
      ok: false,
      error: `Số lượt phải là số nguyên dương từ ${CONVERT_CREDITS_MIN} đến ${CONVERT_CREDITS_MAX.toLocaleString('vi-VN')}.`,
    };
  }
  const credits = Number(creditsText);
  if (credits < CONVERT_CREDITS_MIN || credits > CONVERT_CREDITS_MAX) {
    return {
      ok: false,
      error: `Số lượt phải từ ${CONVERT_CREDITS_MIN} đến ${CONVERT_CREDITS_MAX.toLocaleString('vi-VN')}.`,
    };
  }
  return {
    ok: true,
    body: {
      cohort_id: cohortId,
      credits_per_member: credits,
      request_key: requestKey,
      product_id: resolvedProductId,
    },
    credits,
    toConvert,
  };
}

/**
 * Classifies errors from POST /admin/credits/convert-class:
 * - step_up_required + new_factor_cooloff -> server message, no retry
 * - step_up_required -> prompt MFA retry with same request_key
 * - 7 known refusal codes / 4xx -> exact server message, no retry
 * - Network / 503 / 5xx -> keep dialog open with CONVERT_UNCERTAIN_RETRY_MESSAGE and retry same key
 */
export function convertErrorView(caught) {
  const err = caught && typeof caught === 'object' ? caught : null;
  const detail = err && err.detail && typeof err.detail === 'object' && !Array.isArray(err.detail)
    ? err.detail
    : null;
  const status = typeof err?.status === 'number' ? err.status : null;
  const code =
    (typeof err?.code === 'string' && err.code)
    || (typeof detail?.code === 'string' && detail.code)
    || (typeof detail?.error_code === 'string' && detail.error_code)
    || null;
  const reason =
    (typeof err?.reason === 'string' && err.reason)
    || (typeof detail?.reason === 'string' && detail.reason)
    || null;
  const serverMessage =
    (typeof detail?.message === 'string' && detail.message.trim())
    || (typeof err?.detail === 'string' && err.detail.trim())
    || (Array.isArray(err?.detail) && typeof err.detail[0]?.msg === 'string' && err.detail[0].msg.trim())
    || (typeof err?.message === 'string' && err.message.trim() && !/^HTTP \d+$/.test(err.message) ? err.message.trim() : '');

  if (code === 'step_up_required' && reason === 'new_factor_cooloff') {
    return {
      kind: 'cooloff',
      canRetry: false,
      message: serverMessage || 'Cần chờ hết thời gian chờ sau khi đổi mã hai bước.',
    };
  }
  if (code === 'step_up_required') {
    return {
      kind: 'step_up',
      canRetry: true,
      message: 'Chưa cấp lượt: cần xác minh mã hai bước. Bấm Gửi lại để nhập mã hai bước (dùng cùng mã yêu cầu, không cấp trùng).',
    };
  }
  if (
    (status !== null && status >= 400 && status < 500)
    || (code && KNOWN_REFUSAL_CODES.has(code))
    || (serverMessage && KNOWN_REFUSAL_MESSAGES.has(serverMessage))
  ) {
    return {
      kind: 'refused',
      canRetry: false,
      message: serverMessage || `Yêu cầu bị từ chối${status ? ` (HTTP ${status})` : ''}.`,
    };
  }
  return {
    kind: 'uncertain',
    canRetry: true,
    message: serverMessage && status === 503
      ? `${serverMessage} ${CONVERT_UNCERTAIN_RETRY_MESSAGE}`
      : CONVERT_UNCERTAIN_RETRY_MESSAGE,
  };
}

/**
 * Maps `fn_credit_convert_class` `{ status: 'converted' | 'replay', converted, skipped }`
 * to names taken from `preview.members`, matched by `user_id` only. The RPC emits
 * `user_id: null` for `no_account` skips, so those rows carry no name: pairing
 * them by position could name the wrong person when the class has changed.
 */
export function buildConvertOutcome(reply, preview, creditsPerMember) {
  const members = Array.isArray(preview?.members) ? preview.members : [];
  const nameByUser = new Map();
  for (const member of members) {
    const uid = typeof member?.user_id === 'string' ? member.user_id.trim() : '';
    const displayName = typeof member?.display_name === 'string' && member.display_name.trim()
      ? member.display_name.trim()
      : null;
    if (uid) nameByUser.set(uid.toLowerCase(), displayName || uid);
  }
  const resolveName = (userId, reason) => {
    const uid = typeof userId === 'string' ? userId.trim() : '';
    if (uid) return nameByUser.get(uid.toLowerCase()) || uid;
    return reason === 'no_account' ? 'Một học viên' : 'Học viên không rõ tên';
  };

  const converted = (Array.isArray(reply?.converted) ? reply.converted : []).map((row) => ({
    userId: String(row?.user_id ?? ''),
    name: resolveName(row?.user_id, ''),
    balance: typeof row?.balance === 'number' ? row.balance : null,
    expiresAt: typeof row?.expires_at === 'string' ? row.expires_at : null,
  }));
  const skipped = (Array.isArray(reply?.skipped) ? reply.skipped : []).map((row, index) => {
    const reason = String(row?.reason ?? '');
    return {
      key: `${row?.user_id ?? 'null'}-${reason}-${index}`,
      userId: row?.user_id ? String(row.user_id) : null,
      name: resolveName(row?.user_id, reason),
      reason,
      reasonLabel: convertSkippedReasonLabel(reason),
    };
  });
  const creditsText = Number(creditsPerMember).toLocaleString('vi-VN');
  const summaryText = skipped.length > 0
    ? `Đã cấp ${creditsText} lượt/người cho ${converted.length.toLocaleString('vi-VN')} học viên; bỏ qua ${skipped.length.toLocaleString('vi-VN')} học viên.`
    : `Đã cấp ${creditsText} lượt/người cho ${converted.length.toLocaleString('vi-VN')} học viên.`;
  return {
    status: reply?.status === 'replay' ? 'replay' : 'converted',
    creditsPerMember: Number(creditsPerMember),
    converted,
    skipped,
    summaryText,
  };
}
