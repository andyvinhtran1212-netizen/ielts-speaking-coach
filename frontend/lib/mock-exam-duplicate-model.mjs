// MOCK-EXAM-DUPLICATE-1 (item 376, D-404): "Nhân bản kỳ thi" on the admin
// Kỳ thi list. The copy is a NEW draft made by the existing
// `POST /admin/mock-exams` (`create_exam`; the RPC always makes it a draft
// that is not open). Only the exam's settings are copied: never its dates,
// its papers (test/prompt ids, Speaking topics), its draft step, sittings,
// scores or audience. The admin types a new code and, optionally, new dates.

import { SKILLS, vnLocalToIso } from './mock-exam-org-model.mjs';

const COPY_SUFFIX = ' (bản sao)';

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function modeOf(raw) {
  const v2 = typeof raw?.exam_mode_v2 === 'string' ? raw.exam_mode_v2 : null;
  if (v2 === 'live' || v2 === 'self_paced') return v2;
  return raw?.exam_mode === 'retake' || raw?.exam_mode === 'self_paced' ? 'self_paced' : 'live';
}

/** The title the dialog starts with. */
export function duplicateTitle(raw) {
  const title = typeof raw?.title === 'string' ? raw.title.trim() : '';
  return `${title || 'Kỳ thi'}${COPY_SUFFIX}`;
}

/** Which date fields the dialog asks for: `starts_at` only for a live exam with the audiences flag on. */
export function duplicateDateFields(raw, audiencesEnabled) {
  return audiencesEnabled && modeOf(raw) === 'live' ? 'starts_at' : 'window';
}

/**
 * Body for `POST /admin/mock-exams`. `raw` is the source row of
 * `GET /admin/mock-exams`; `input` holds what the admin typed (dates as
 * Vietnam-time "YYYY-MM-DDTHH:mm", empty = not set). With the flag off no
 * migration-445 field is sent (the server would answer 409 audiences_disabled).
 */
export function buildDuplicateBody(raw, input, audiencesEnabled) {
  const code = typeof input?.code === 'string' ? input.code.trim() : '';
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  if (!code) return { ok: false, error: 'Nhập mã kỳ thi mới.' };
  if (!title) return { ok: false, error: 'Nhập tên kỳ thi.' };

  const body = { code, title, private_content_copy: true, exam_mode: modeOf(raw) };
  for (const key of ['total_minutes', 'reading_minutes', 'writing_minutes', 'review_sla_days']) {
    const value = positiveInt(raw?.[key]);
    if (value !== null) body[key] = value;
  }
  if (typeof raw?.post_test_capture_required === 'boolean') body.post_test_capture_required = raw.post_test_capture_required;
  if (typeof raw?.cohort_id === 'string' && raw.cohort_id) body.cohort_id = raw.cohort_id;

  if (audiencesEnabled) {
    const skills = Array.isArray(raw?.skills) ? SKILLS.filter((s) => raw.skills.includes(s)) : [];
    if (skills.length) body.skills = skills;
    if (typeof raw?.allow_early_advance === 'boolean') body.allow_early_advance = raw.allow_early_advance;
  }

  const date = (value, label) => {
    if (!value) return { ok: true, value: null };
    const iso = vnLocalToIso(value);
    return iso ? { ok: true, value: iso } : { ok: false, error: `${label} không hợp lệ.` };
  };
  if (duplicateDateFields(raw, audiencesEnabled) === 'starts_at') {
    const startsAt = date(input?.startsAt, 'Giờ bắt đầu');
    if (!startsAt.ok) return startsAt;
    if (startsAt.value) body.starts_at = startsAt.value;
  } else {
    const from = date(input?.openFrom, 'Giờ mở');
    if (!from.ok) return from;
    const until = date(input?.openUntil, 'Giờ đóng');
    if (!until.ok) return until;
    if (from.value && until.value && Date.parse(until.value) <= Date.parse(from.value)) {
      return { ok: false, error: 'Giờ đóng phải sau giờ mở.' };
    }
    if (from.value) body.open_from = from.value;
    if (until.value) body.open_until = until.value;
  }
  return { ok: true, value: body };
}

const SETTING_LABELS = {
  title: 'Tên kỳ thi', exam_mode: 'Cách thi', total_minutes: 'Tổng thời gian', reading_minutes: 'Thời gian Reading',
  writing_minutes: 'Thời gian Writing', review_sla_days: 'Hạn chữa bài', post_test_capture_required: 'Phiếu sau thi',
  cohort_id: 'Lớp', skills: 'Kỹ năng', allow_early_advance: 'Cho làm phần sau sớm', starts_at: 'Giờ bắt đầu',
  open_from: 'Giờ mở', open_until: 'Giờ đóng', private_content_copy: 'Bản riêng của đề',
};
const DATE_KEYS = new Set(['starts_at', 'open_from', 'open_until']);

/** Human label of a copied setting, for "chưa lưu được" notices. */
export function settingLabel(key) {
  return SETTING_LABELS[key] || key;
}

/**
 * The copied settings that `row` (a persisted exam row) does not hold yet.
 * Used when a create failed but a draft with the issued code exists: the
 * API may have committed the draft and lost the follow-up write or the
 * response. `code` is how the row was found, so it is not compared.
 */
export function missingSettings(body, row) {
  if (!body || !row) return [];
  const missing = [];
  for (const [key, want] of Object.entries(body)) {
    if (key === 'code') continue;
    const have = row[key];
    let same;
    if (key === 'exam_mode') same = modeOf(row) === want;
    else if (key === 'private_content_copy') same = have === undefined || have === want;
    else if (key === 'skills') {
      const got = Array.isArray(have) ? [...new Set(have)] : [];
      same = got.length === want.length && want.every((s) => got.includes(s));
    } else if (DATE_KEYS.has(key)) same = typeof have === 'string' && Date.parse(have) === Date.parse(want);
    else same = have === want;
    if (!same) missing.push(key);
  }
  return missing;
}

/** The PATCH /admin/mock-exams/{id} body that stores the missing settings again. */
export function missingSettingsPatch(body, missing) {
  const patch = {};
  for (const key of missing) if (key !== 'private_content_copy' && key in body) patch[key] = body[key];
  return patch;
}
