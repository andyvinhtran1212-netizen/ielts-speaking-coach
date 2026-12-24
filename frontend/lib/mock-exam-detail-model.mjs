// MOCKORG-0086 T034 — Nhánh 1 (mục 841 · D-1067): pure state & formatting model
// for `/admin/mock-tests/[examId]`. Reuses `admin-mock-live-model.mjs` and
// normalizes both legacy (`sequential`/`retake`) and new (`live`/`self_paced`)
// exam mode names. Note: no design sheet `AdminKyThiChiTiet` exists yet; rules
// follow FR-145…FR-151 directly.

import { normalizeLiveSnapshot } from './admin-mock-live-model.mjs';
import { normalizeAudience } from './mock-exam-org-model.mjs';

export const DETAIL_TABS = Object.freeze([
  { id: 'de', label: 'Đề' },
  { id: 'thi-sinh', label: 'Thí sinh' },
  { id: 'theo-doi', label: 'Theo dõi' },
  { id: 'cham', label: 'Chấm' },
  { id: 'phan-tich', label: 'Phân tích' },
  { id: 'tra-ket-qua', label: 'Trả kết quả' },
  { id: 'nhat-ky', label: 'Nhật ký' },
]);

const TAB_IDS = new Set(DETAIL_TABS.map((t) => t.id));
const TIMED_SECTIONS = new Set(['listening', 'reading', 'writing']);

export const SECTION_LABELS = Object.freeze({
  not_started: 'Chưa bắt đầu',
  listening: 'Listening',
  reading: 'Reading',
  writing: 'Writing',
  speaking: 'Speaking',
  done: 'Hoàn tất',
});

export const SELF_PACED_STATUS_LABELS = Object.freeze({
  not_started: 'Chưa bắt đầu',
  in_progress: 'Đang làm',
  submitted: 'Đã nộp',
  missed: 'Không dự thi',
});

const SUBMITTED_SITTING_STATES = new Set([
  'submitted', 'all_submitted', 'speaking_pending', 'reviewed', 'released',
]);

const VN_DATE_TIME = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const VN_TIME = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

export function normalizeExamMode(value) {
  const mode = text(value);
  if (mode === 'retake' || mode === 'self_paced') return 'self_paced';
  return 'live';
}

export function defaultTabForState(state) {
  switch (state) {
    case 'open':
    case 'running':
      return 'theo-doi';
    case 'grading':
      return 'cham';
    case 'released':
    case 'ended':
    case 'archived':
      return 'phan-tich';
    default:
      return 'de';
  }
}

export function resolveDetailTab(rawTab, state) {
  const candidate = text(rawTab);
  if (TAB_IDS.has(candidate)) return candidate;
  return defaultTabForState(state);
}

/**
 * Normalize `GET /admin/mock-exams/{id}/live` accepting both legacy and new
 * `exam_mode` strings before delegating to `normalizeLiveSnapshot`.
 */
export function normalizeDetailLiveSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || !raw.exam || typeof raw.exam !== 'object') return null;
  const rawMode = text(raw.exam.exam_mode_v2) || text(raw.exam.exam_mode) || 'sequential';
  const legacyMode = rawMode === 'self_paced' || rawMode === 'retake' ? 'retake' : 'sequential';
  const normalized = normalizeLiveSnapshot({
    ...raw,
    exam: { ...raw.exam, exam_mode: legacyMode },
  });
  if (!normalized) return null;
  const rawStudents = Array.isArray(raw.students) ? raw.students : [];
  const rawByKey = new Map();
  let hasSelfPacedTiming = false;
  for (const rs of rawStudents) {
    if (!rs || typeof rs !== 'object') continue;
    const key = text(rs.sitting_id) || text(rs.user_id) || text(rs.student_name);
    if (key) rawByKey.set(key, rs);
    if (
      Object.prototype.hasOwnProperty.call(rs, 'section_time_left_seconds') ||
      Object.prototype.hasOwnProperty.call(rs, 'expected_end_at') ||
      Object.prototype.hasOwnProperty.call(rs, 'current_section') ||
      Object.prototype.hasOwnProperty.call(rs, 'self_paced_state')
    ) {
      hasSelfPacedTiming = true;
    }
  }
  const mode = legacyMode === 'retake' ? 'self_paced' : 'live';
  const students = normalized.students.map((st) => {
    const key = st.sittingId || st.userId || st.studentName;
    const rs = rawByKey.get(key) || {};
    const timeLeft = typeof rs.section_time_left_seconds === 'number' && Number.isFinite(rs.section_time_left_seconds)
      ? rs.section_time_left_seconds
      : null;
    return {
      ...st,
      sectionTimeLeftSeconds: timeLeft,
      expectedEndAt: text(rs.expected_end_at) || null,
      currentSection: text(rs.current_section) || null,
      selfPacedState: text(rs.self_paced_state) || null,
    };
  });
  return {
    ...normalized,
    exam: {
      ...normalized.exam,
      mode,
      hasSelfPacedTiming: mode === 'self_paced' && hasSelfPacedTiming,
    },
    students,
  };
}

/**
 * FR-151: exactly four statuses for a self-paced exam. No break-between-sections
 * state exists; a learner who disconnected while working stays `in_progress`.
 */
export function selfPacedStudentStatus(student, exam, nowMs = Date.now()) {
  if (!student) return 'not_started';
  const rawStatus = text(student.status);
  if (rawStatus === 'void' || rawStatus === 'voided') return 'missed';
  const sections = Object.values(student.sections || {});
  if (SUBMITTED_SITTING_STATES.has(rawStatus) || (sections.length > 0 && sections.every((s) => s.state === 'submitted'))) {
    return 'submitted';
  }
  if (!student.started) {
    const closeMs = Date.parse(exam?.openUntil || '');
    if (Number.isFinite(closeMs) && nowMs > closeMs) return 'missed';
    return 'not_started';
  }
  return 'in_progress';
}

export function activeSelfPacedSection(student, configuredSections = []) {
  const ordered = configuredSections.length
    ? configuredSections
    : Object.keys(student?.sections || {});
  for (const key of ordered) {
    if (student?.sections?.[key]?.state === 'working') return key;
  }
  return null;
}

export function canAddExtraTime(mode, student, exam, nowMs = Date.now()) {
  if (mode !== 'self_paced' || !student?.sittingId) return false;
  if (selfPacedStudentStatus(student, exam, nowMs) !== 'in_progress') return false;
  const active = activeSelfPacedSection(student, Object.keys(student.sections || {}));
  return Boolean(active && TIMED_SECTIONS.has(active));
}

export function formatVnDateTime(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value || '');
  if (!Number.isFinite(ms)) return '—';
  const p = Object.fromEntries(VN_DATE_TIME.formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.hour}:${p.minute} ${p.day}/${p.month}/${p.year}`;
}

export function formatVnTime(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value || '');
  if (!Number.isFinite(ms)) return '—';
  const p = Object.fromEntries(VN_TIME.formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.hour}:${p.minute}`;
}

export function formatClock(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return `${hours ? `${hours}:${String(minutes).padStart(2, '0')}` : minutes}:${String(rest).padStart(2, '0')}`;
}

const MODE_WORDS = {
  complete_only: 'chỉ người chấm xong',
  include_partial: 'gồm cả phần đã chấm xong',
  live: 'phòng thi cùng giờ',
  self_paced: 'làm trong khoảng thời gian',
};

function labelForSkill(skill) {
  return SECTION_LABELS[text(skill)] || 'kỹ năng';
}

function formatBandValue(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num.toFixed(1) : '—';
}

/**
 * Convert one `mock_exam_events` row into human-readable Vietnamese with zero
 * raw machine codes or UUIDs.
 */
export function humanizeEvent(event) {
  const kind = text(event?.kind);
  const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
  const actor = text(event?.actor_name) || text(event?.actor_display_name) || 'Hệ thống';
  const time = formatVnDateTime(event?.created_at);
  let summary = 'Hoạt động kỳ thi';

  switch (kind) {
    case 'room_opened':
      summary = 'Mở phòng thi';
      break;
    case 'room_closed':
      summary = 'Đóng phòng thi';
      break;
    case 'section_started':
      summary = `Bắt đầu phần ${labelForSkill(payload.section)}`;
      break;
    case 'section_collected':
      summary = `Thu bài phần ${labelForSkill(payload.section || payload.from_section)}`;
      break;
    case 'audience_added': {
      const count = Number(payload.count ?? payload.added);
      summary = Number.isFinite(count) && count > 0 ? `Thêm ${count} thí sinh` : 'Cập nhật danh sách thí sinh';
      break;
    }
    case 'window_changed':
      summary = 'Cập nhật thời gian mở thi';
      break;
    case 'extra_time': {
      const sec = Number(payload.seconds);
      const min = Number.isFinite(sec) ? Math.max(1, Math.round(sec / 60)) : null;
      const reason = text(payload.reason);
      const base = min ? `Cộng ${min} phút cho ${labelForSkill(payload.section)}` : `Cộng giờ cho ${labelForSkill(payload.section)}`;
      summary = reason ? `${base} (lý do: ${reason})` : base;
      break;
    }
    case 'room_message': {
      const body = text(payload.body);
      summary = body ? `Nhắn cả phòng: ${body}` : 'Gửi tin nhắn phòng thi';
      break;
    }
    case 'released': {
      const modeText = MODE_WORDS[text(payload.mode)];
      summary = modeText ? `Bắt đầu trả kết quả (${modeText})` : 'Bắt đầu trả kết quả';
      break;
    }
    case 'release_summary': {
      const released = Number(payload.released ?? 0);
      const partial = Number(payload.partial ?? 0);
      const skipped = Number(payload.skipped ?? 0);
      const parts = [`${released} đã trả đủ`];
      if (partial > 0) parts.push(`${partial} trả một phần`);
      if (skipped > 0) parts.push(`${skipped} bỏ qua`);
      summary = `Hoàn tất trả kết quả: ${parts.join(', ')}`;
      break;
    }
    case 'score_edited': {
      const reason = text(payload.reason);
      const base = `Sửa điểm ${labelForSkill(payload.skill)}: ${formatBandValue(payload.old_band)} → ${formatBandValue(payload.new_band)}`;
      summary = reason ? `${base} (lý do: ${reason})` : base;
      break;
    }
    case 'makeup_granted':
      summary = 'Giao lượt thi bù';
      break;
    default:
      summary = 'Hoạt động kỳ thi';
  }

  return {
    id: text(event?.id) || `${kind}-${time}-${actor}`,
    time,
    actor,
    summary,
  };
}

export function normalizeEvents(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  return raw.items
    .filter((item) => item && typeof item === 'object')
    .map(humanizeEvent);
}

const EXCLUDED_LABELS = { no_account: 'Chưa có tài khoản nên chưa chọn được' };

/** `GET /admin/mock-exams/{id}/audience`, read by the same rules as the setup page. */
export function normalizeAudienceItems(raw) {
  const audience = normalizeAudience(raw);
  if (!audience) return null;
  return audience.items.map((item) => ({
    id: item.studentId,
    name: item.name,
    source: item.source,
    selected: item.selected,
    skills: item.skills,
    excludedReason: EXCLUDED_LABELS[item.note] || '',
  }));
}

export function legacyConsoleHref(examId, tab = 'live') {
  return `/admin/mock-tests?view=console&tab=${encodeURIComponent(tab)}&exam_id=${encodeURIComponent(examId)}`;
}

export function isConflictError(err) {
  const status = err && typeof err === 'object' ? Number(err.status) : NaN;
  if (status === 409) return true;
  const msg = String(err?.message || err || '');
  return /\b409\b/.test(msg);
}

// ── Nhánh 2 (mục 841 · D-1067): Chấm, Phân tích, Trả kết quả, Sửa điểm, 307 ──

export const INSUFFICIENT_ANALYTICS_COPY = 'Chưa đủ bài để tính';
export const SCORE_EDIT_FEEDBACK_WARNING = 'Điểm trong bài chữa đã trả không đổi theo.';
export const MIN_ANALYTICS_SAMPLE = 5;

const EDITABLE_SCORE_SKILLS = new Set(['listening', 'reading', 'writing', 'speaking']);

export function scoreEditNeedsFeedbackWarning(skill) {
  const s = text(skill).toLowerCase();
  return s === 'writing' || s === 'speaking';
}

export function validateScoreEdit({ skill, band, reason } = {}) {
  const normalizedSkill = text(skill).toLowerCase();
  if (!EDITABLE_SCORE_SKILLS.has(normalizedSkill)) {
    return { ok: false, error: 'Hãy chọn kỹ năng cần sửa điểm.' };
  }
  const num = Number(band);
  if (band === '' || band == null || !Number.isFinite(num) || num < 0 || num > 9 || Math.round(num * 2) !== num * 2) {
    return { ok: false, error: 'Band mới phải từ 0.0 đến 9.0, theo bước 0.5.' };
  }
  const trimmedReason = text(reason);
  if (trimmedReason.length < 3) {
    return { ok: false, error: 'Cần ghi lý do sửa điểm (tối thiểu 3 ký tự).' };
  }
  return { ok: true, skill: normalizedSkill, band: num, reason: trimmedReason };
}

export function makeReleaseRequestKey() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `rel-${globalThis.crypto.randomUUID()}`;
  }
  return `rel-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function shouldRotateReleaseRequestKey(err) {
  if (!isConflictError(err)) return false;
  const msg = String(err?.message || err?.detail?.message || err?.detail || '').toLowerCase();
  return (
    msg.includes('đang chạy') ||
    msg.includes('đã dừng') ||
    msg.includes('running') ||
    msg.includes('stopped') ||
    msg.includes('in_progress') ||
    msg.includes('aborted')
  );
}

export function normalizeReviewRosterSummary(raw) {
  const rows = Array.isArray(raw?.items)
    ? raw.items
    : Array.isArray(raw?.rows)
      ? raw.rows
      : Array.isArray(raw)
        ? raw
        : [];
  return rows
    .filter((r) => r && typeof r === 'object')
    .map((r, index) => {
      const reviewStatus = text(r.review_status) || text(r.status) || 'queued';
      const bands = r.final_bands && typeof r.final_bands === 'object' ? r.final_bands : {};
      const listening = Number(bands.listening ?? r.listening_band ?? r.listening?.band);
      const reading = Number(bands.reading ?? r.reading_band ?? r.reading?.band);
      const writing = Number(bands.writing ?? r.writing_band ?? r.writing?.band);
      const speaking = Number(bands.speaking ?? r.speaking_band ?? r.speaking?.band);
      const overall = Number(bands.overall ?? r.overall_band);
      const completeSkills = ['listening', 'reading', 'writing', 'speaking'].filter((k) => {
        const val = k === 'listening' ? listening : k === 'reading' ? reading : k === 'writing' ? writing : speaking;
        return Number.isFinite(val);
      });
      return {
        sittingId: text(r.sitting_id) || text(r.sittingId) || `s-${index}`,
        reviewId: text(r.review_id) || text(r.id) || '',
        studentName: text(r.student_name) || text(r.full_name) || 'Học viên',
        reviewStatus,
        isReady: reviewStatus === 'reviewed',
        isReleased: reviewStatus === 'released',
        bands: {
          listening: Number.isFinite(listening) ? listening : null,
          reading: Number.isFinite(reading) ? reading : null,
          writing: Number.isFinite(writing) ? writing : null,
          speaking: Number.isFinite(speaking) ? speaking : null,
          overall: Number.isFinite(overall) ? overall : null,
        },
        completeSkills,
        isPartial: completeSkills.length > 0 && completeSkills.length < 4,
      };
    });
}

export function computeAnalysisSummary(rosterRows, minSample = MIN_ANALYTICS_SAMPLE) {
  const rows = Array.isArray(rosterRows) ? rosterRows : [];
  const counted = rows.filter((r) => r && (r.isReady || r.isReleased));
  const skillKeys = ['listening', 'reading', 'writing', 'speaking'];
  const skills = skillKeys.map((key) => {
    const vals = counted
      .map((r) => r.bands?.[key])
      .filter((v) => typeof v === 'number' && Number.isFinite(v));
    if (vals.length < minSample) {
      return { key, label: SECTION_LABELS[key] || key, count: vals.length, sufficient: false, average: null };
    }
    const avg = vals.reduce((acc, v) => acc + v, 0) / vals.length;
    return { key, label: SECTION_LABELS[key] || key, count: vals.length, sufficient: true, average: Math.round(avg * 10) / 10 };
  });
  const overallVals = counted
    .map((r) => r.bands?.overall)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const overall = overallVals.length < minSample
    ? { count: overallVals.length, sufficient: false, average: null }
    : {
        count: overallVals.length,
        sufficient: true,
        average: Math.round((overallVals.reduce((acc, v) => acc + v, 0) / overallVals.length) * 10) / 10,
      };
  return {
    totalRows: rows.length,
    countedRows: counted.length,
    minSample,
    overall,
    skills,
  };
}

export function buildLegacyMockRedirectTarget(kind, rawParams = {}) {
  const get = (key) => {
    const val = rawParams?.[key];
    const s = Array.isArray(val) ? val[0] : val;
    return text(s);
  };
  if (get('embed') === '1') return null;
  const examId = get('mock_exam_id') || get('exam_id');
  if (!examId) return '/admin/mock-tests';
  const tab = kind === 'mock-live' ? 'theo-doi' : kind === 'mock-reviews' ? 'cham' : 'de';
  const qs = new URLSearchParams();
  qs.set('tab', tab);
  for (const key of ['review_id', 'sitting_id', 'mock_exam_id']) {
    const v = get(key);
    if (v) qs.set(key, v);
  }
  return `/admin/mock-tests/${encodeURIComponent(examId)}?${qs.toString()}`;
}
