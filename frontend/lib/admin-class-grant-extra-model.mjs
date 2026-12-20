// ADMINIA-0074 G09-T29 / FR-09-054 / D-279 (ADMIN-EXTEND-GRANT-EXTRA-1 part 2).
// Pure helpers for granting extra AI credits to a class or selected learners.

export const GRANT_EXTRA_CREDITS_MIN = 1;
export const GRANT_EXTRA_CREDITS_MAX = 100_000;
export const GRANT_EXTRA_REASON_MIN = 3;
export const GRANT_EXTRA_REASON_MAX = 500;

export const CREDIT_METERING_NOTE = 'Lượt chỉ bị trừ khi hệ thống bật tính lượt.';
export const GRANT_EXTRA_UNCERTAIN_RETRY_MESSAGE =
  'Chưa rõ đã cấp chưa, bấm Gửi lại (không cấp trùng)';

export const GRANT_EXTRA_SKIPPED_REASON_LABELS = Object.freeze({
  no_class_entitlement: 'Chưa có quyền học của lớp này',
  not_usable: 'Quyền học không dùng được (hết hạn/đã thu hồi)',
});

const KNOWN_REFUSAL_CODES = new Set([
  'cohort_not_found',
  'entitlement_not_found',
  'not_in_cohort',
  'empty_selection',
  'request_key_conflict',
  'note_contains_contact',
]);

const KNOWN_REFUSAL_MESSAGES = new Set([
  'Không tìm thấy lớp.',
  'Không tìm thấy quyền học này của học viên.',
  'Có học viên không thuộc lớp này.',
  'Chưa chọn học viên nào. Chọn ít nhất một học viên, hoặc cấp cho cả lớp.',
  'Mã yêu cầu này đã dùng với số lượt hoặc lý do khác. Tải lại trang rồi cấp lại.',
  'Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.',
]);

export function skippedReasonLabel(reason) {
  const key = String(reason ?? '');
  return GRANT_EXTRA_SKIPPED_REASON_LABELS[key] || key || 'Không đủ điều kiện';
}

/** Deduplicated activated members (those with a user_id UUID) from the class roster. */
export function activatedRosterMembers(members) {
  const seen = new Set();
  const out = [];
  for (const member of members ?? []) {
    const uid = typeof member?.user_id === 'string' ? member.user_id.trim() : '';
    if (!uid) continue;
    const key = uid.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      userId: uid,
      studentId: String(member.student_id ?? uid),
      studentCode: member.student_code ?? null,
      name: String(member.name || uid),
    });
  }
  return out;
}

/**
 * Validates the form before confirm/send and builds the exact GrantExtra request body:
 * - mode === 'all': omits `user_ids` completely
 * - mode === 'selected': sends `user_ids` array (must have >= 1 activated learner)
 */
export function validateGrantExtra(draft, { cohortId, cohortName = '', members = [], requestKey }) {
  const scope = draft?.mode === 'selected' ? 'selected' : 'all';
  const creditsText = String(draft?.credits ?? '').trim();
  if (!/^\d+$/.test(creditsText)) {
    return {
      ok: false,
      error: `Số lượt phải là số nguyên từ ${GRANT_EXTRA_CREDITS_MIN} đến ${GRANT_EXTRA_CREDITS_MAX.toLocaleString('vi-VN')}.`,
    };
  }
  const credits = Number(creditsText);
  if (credits < GRANT_EXTRA_CREDITS_MIN) {
    return {
      ok: false,
      error: `Số lượt phải từ ${GRANT_EXTRA_CREDITS_MIN} đến ${GRANT_EXTRA_CREDITS_MAX.toLocaleString('vi-VN')}.`,
    };
  }
  if (credits > GRANT_EXTRA_CREDITS_MAX) {
    return {
      ok: false,
      error: `Số lượt tối đa ${GRANT_EXTRA_CREDITS_MAX.toLocaleString('vi-VN')}.`,
    };
  }
  const reason = String(draft?.reason ?? '').trim();
  if (reason.length < GRANT_EXTRA_REASON_MIN) {
    return { ok: false, error: `Lý do cần ít nhất ${GRANT_EXTRA_REASON_MIN} ký tự.` };
  }
  if (reason.length > GRANT_EXTRA_REASON_MAX) {
    return { ok: false, error: `Lý do tối đa ${GRANT_EXTRA_REASON_MAX} ký tự.` };
  }

  const activated = activatedRosterMembers(members);
  const unactivatedCount = Math.max(0, (members?.length ?? 0) - activated.length);
  const allowedByLower = new Map(activated.map((m) => [m.userId.toLowerCase(), m.userId]));

  if (scope === 'selected') {
    const picked = [];
    const seen = new Set();
    for (const rawId of draft?.selectedUserIds ?? []) {
      const canonical = allowedByLower.get(String(rawId ?? '').trim().toLowerCase());
      if (!canonical) continue;
      const lower = canonical.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      picked.push(canonical);
    }
    if (!picked.length) {
      return {
        ok: false,
        error: 'Chưa chọn học viên nào. Chọn ít nhất một học viên, hoặc cấp cho cả lớp.',
      };
    }
    const label = cohortName ? ` của lớp “${cohortName}”` : '';
    return {
      ok: true,
      headCount: picked.length,
      body: {
        cohort_id: cohortId,
        user_ids: picked,
        credits,
        reason,
        request_key: requestKey,
      },
      confirmText: `Xác nhận cấp thêm ${credits.toLocaleString('vi-VN')} lượt/người cho ${picked.length.toLocaleString('vi-VN')} học viên đã chọn${label}? Lý do: “${reason}”.`,
    };
  }

  const label = cohortName ? ` “${cohortName}”` : '';
  const unactivatedNote = unactivatedCount > 0
    ? ` (${unactivatedCount.toLocaleString('vi-VN')} học viên chưa kích hoạt tài khoản không có sổ lượt để nhận.)`
    : '';
  return {
    ok: true,
    headCount: activated.length,
    body: {
      cohort_id: cohortId,
      credits,
      reason,
      request_key: requestKey,
    },
    confirmText: `Xác nhận cấp thêm ${credits.toLocaleString('vi-VN')} lượt/người cho cả lớp${label} (${activated.length.toLocaleString('vi-VN')} học viên đã kích hoạt tài khoản)? Lý do: “${reason}”.${unactivatedNote}`,
  };
}

/**
 * Classifies an error from POST /admin/credits/grant-extra:
 * - Step-up MFA (admin-learner-profile-model.mjs:302-305): cooloff shows server message;
 *   step_up_required prompts admin to retry with MFA using the SAME request_key.
 * - Definite 4xx refusal (5 GrantExtraRefused codes + 422 note_contains_contact): shows exact server message.
 * - Network / 503 / 5xx: keeps dialog open with GRANT_EXTRA_UNCERTAIN_RETRY_MESSAGE and retries with SAME request_key.
 */
export function grantExtraErrorView(caught) {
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
    message: GRANT_EXTRA_UNCERTAIN_RETRY_MESSAGE,
  };
}

/** Maps `{ granted, skipped }` response rows to roster names and Vietnamese skip labels. */
export function buildGrantExtraOutcome(reply, members, credits) {
  const nameByUser = new Map();
  for (const member of members ?? []) {
    if (typeof member?.user_id === 'string' && member.user_id.trim()) {
      nameByUser.set(member.user_id.trim().toLowerCase(), String(member.name || member.user_id));
    }
  }
  const resolveName = (userId) => {
    const raw = String(userId ?? '');
    return nameByUser.get(raw.toLowerCase()) || raw || 'Học viên không rõ tên';
  };
  const granted = (Array.isArray(reply?.granted) ? reply.granted : []).map((row) => ({
    userId: String(row?.user_id ?? ''),
    name: resolveName(row?.user_id),
    balance: typeof row?.balance === 'number' ? row.balance : null,
  }));
  const skipped = (Array.isArray(reply?.skipped) ? reply.skipped : []).map((row) => ({
    userId: String(row?.user_id ?? ''),
    name: resolveName(row?.user_id),
    reason: String(row?.reason ?? ''),
    reasonLabel: skippedReasonLabel(row?.reason),
  }));
  const creditsText = Number(credits).toLocaleString('vi-VN');
  const summaryText = skipped.length > 0
    ? `Đã cấp thêm ${creditsText} lượt/người cho ${granted.length.toLocaleString('vi-VN')} học viên; bỏ qua ${skipped.length.toLocaleString('vi-VN')} học viên.`
    : `Đã cấp thêm ${creditsText} lượt/người cho ${granted.length.toLocaleString('vi-VN')} học viên.`;
  return { credits: Number(credits), granted, skipped, summaryText };
}
