// Learner profile (ADMINIA-0074 FR-022…FR-024, FR-030, FR-031; plan 5.4;
// G09-T11a). Pure helpers for the page: tabs in the URL, and the text of each
// block of the Tổng quan tab from GET /admin/learners/{ref}/overview (G09-T04).
// A block the API could not read is null; a field with no source yet is null
// too and reads "chưa có", never 0 or "Đang ổn".
import { balanceCards, userIdFromRef } from './admin-credits-model.mjs';
import { NOT_YET, formatDay, profileHref } from './admin-learners-model.mjs';
import { internalHref } from './internal-href.mjs';

/** FR-023: five tabs, each with its own URL. */
export const PROFILE_TABS = [
  { id: 'tong-quan', label: 'Tổng quan' },
  { id: 'hoc-tap', label: 'Học tập' },
  { id: 'ghi-chu', label: 'Ghi chú chăm sóc' },
  { id: 'khoa-va-quyen', label: 'Khoá và quyền' },
  { id: 'nhat-ky', label: 'Nhật ký hệ thống' },
];
const TAB_IDS = PROFILE_TABS.map((t) => t.id);

/**
 * What a tab not built in this task waits on, in plain words.
 * All five tabs are now built (AI cost shipped in mục 426 · D-463).
 * @type {Record<string, string>}
 */
export const TAB_PENDING = {};

/** @returns {string} a tab id; an unknown or missing `?tab=` is Tổng quan. */
export function parseTab(search = '') {
  const tab = new URLSearchParams(String(search || '').replace(/^\?/, '')).get('tab') || '';
  return TAB_IDS.includes(tab) ? tab : 'tong-quan';
}

/** @returns {string} the tab's URL; Tổng quan has no `?tab=`. */
export function tabHref(ref, tab) {
  return tab === 'tong-quan' || !TAB_IDS.includes(tab) ? profileHref(ref) : `${profileHref(ref)}?tab=${tab}`;
}

/** FR-022: an `s-…` ref of a person with an account is shown under `u-…`. */
export function canonicalHref(ref, canonicalRef, search = '') {
  if (!canonicalRef || String(canonicalRef).toLowerCase() === String(ref || '').toLowerCase()) return null;
  const query = String(search || '').replace(/^\?/, '');
  return `${profileHref(canonicalRef)}${query ? `?${query}` : ''}`;
}

/** "Gửi nhắc" for one person: the refs travel in the URL, the name in sessionStorage. */
export function notifyOneHref(ref) {
  return `/admin/notifications?${new URLSearchParams({ from: 'learner', ids: ref })}`;
}

/** @type {Record<string, string>} */
export const BLOCK_LABEL = {
  alerts: 'Cảnh báo',
  goal: 'Mục tiêu',
  continuity: 'Độ liên tục',
  assigned: 'Bài được giao',
  scores: 'Điểm theo thời gian',
  assignments: 'Bài được giao (có bài chưa xác định được)',
  course_access: 'Khoá và quyền (mua khoá online)',
};

/** @type {Record<string, string>} */
export const ALERT_LABEL = {
  late_streak: 'nộp trễ liên tiếp',
  inactive: 'không hoạt động',
  bought_not_started: 'mua khoá, chưa học',
  band_drop: 'điểm tụt',
  course_expiring: 'quyền khoá sắp hết hạn',
  low_credits: 'sắp hết lượt chấm',
};

/**
 * LEARNER-BOUGHT-NOT-STARTED-1 (D-333): the profile tab an alert's action opens,
 * or null when the action is text only.
 * @param {string} code
 * @returns {string | null}
 */
export function alertActionTab(code) {
  return code === 'bought_not_started' ? 'khoa-va-quyen' : null;
}

/**
 * @param {any} alerts
 * @returns {{ open: { code: string, text: string, action: string }[], off: string, undecided: string } | null}
 */
export function alertsView(alerts) {
  if (!alerts) return null;
  const names = (codes) => (codes || []).map((c) => ALERT_LABEL[c] || c).join(' · ');
  return {
    open: alerts.open || [],
    off: alerts.checked_off?.length ? `Không bật: ${names(alerts.checked_off)}.` : '',
    undecided: alerts.undecided?.length ? `Chưa xác định được: ${names(alerts.undecided)}.` : '',
  };
}

const DAY = 86_400_000;
function daysUntil(iso, now) {
  if (!iso) return null;
  const at = Date.parse(`${String(iso).slice(0, 10)}T00:00:00+07:00`);
  if (Number.isNaN(at)) return null;
  const today = Date.parse(`${new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10)}T00:00:00+07:00`);
  return Math.round((at - today) / DAY);
}
function leftText(days) {
  if (days === null) return '';
  if (days > 0) return `còn ${days} ngày`;
  if (days === 0) return 'hôm nay';
  return `đã qua ${-days} ngày`;
}

/**
 * FR-030: both sources with their label; "Dùng giá trị này" only when they disagree.
 * @returns {{ rows: { use: 'admin' | 'learner', source: string, band: string, date: string, left: string }[], conflict: boolean, estimated: string } | null}
 */
export function goalView(goal, now = new Date()) {
  if (!goal) return null;
  const band = (v) => (typeof v === 'number' ? v.toFixed(1) : 'Chưa nhập');
  const row = (use, source, b, d) => ({
    use, source, band: band(b), date: d ? formatDay(d) : 'Chưa nhập', left: leftText(daysUntil(d, now)),
  });
  return {
    rows: [
      row('admin', 'Admin nhập', goal.admin?.target_band, goal.admin?.target_date),
      row('learner', 'Học viên khai', goal.learner?.target_band, goal.learner?.exam_date),
    ],
    conflict: Boolean(goal.conflict),
    estimated: typeof goal.estimated_band === 'number'
      ? `Band ước tính hiện tại: ${goal.estimated_band.toFixed(1)} (Overall của kỳ thi thử gần nhất đủ bốn kỹ năng).`
      : 'Chưa có band ước tính: cần một kỳ thi thử đã trả đủ bốn kỹ năng.',
  };
}

/** The goals exactly as the page showed them (POST …/goal/resolve compares them under lock). */
export function goalSeen(goal) {
  return {
    admin: { target_band: goal?.admin?.target_band ?? null, target_date: goal?.admin?.target_date ?? null },
    learner: { target_band: goal?.learner?.target_band ?? null, exam_date: goal?.learner?.exam_date ?? null },
  };
}

/** The confirm line before the goal is written into both places. */
export function goalConfirmText(view, use) {
  const row = view?.rows.find((r) => r.use === use);
  if (!row) return '';
  return `Ghi band ${row.band}, ngày thi ${row.date} (${row.source.toLowerCase()}) vào cả hồ sơ lớp và trang Tài khoản của học viên? Giá trị cũ ghi vào Nhật ký hệ thống.`;
}

// Only a 409 refusal says for sure that nothing was written. On 5xx,
// safe_detail() forwards deliberate {code, message} dicts with error_code=code
// (and sanitizes everything else to internal_error); a network failure says
// nothing, so the write may have committed: say the outcome is unknown and let
// the reload show the canonical goal.
const GOAL_REFUSED = new Set(['goal_changed', 'learner_not_linked', 'no_conflict']);
/** The API's own sentence for a refused write; outcome-unknown wording otherwise. */
export function goalErrorText(caught) {
  const err = /** @type {any} */ (caught) || {};
  if (GOAL_REFUSED.has(err.code) && err.message) return err.message;
  return `Chưa chắc mục tiêu đã được lưu (${err.message || 'lỗi không xác định'}). Đã tải lại hồ sơ để xem giá trị hiện tại; kiểm tra lại trước khi thử lần nữa.`;
}

const WEEKDAYS = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
/**
 * FR-031: 8 weeks × 7 days, the current week last; a day after today is empty.
 * @returns {{ weekdays: string[], weeks: { cells: ('on' | 'off' | 'future')[] }[], activeDays: number, pastDays: number, streak: string, minutes: string } | null}
 */
export function continuityView(continuity) {
  if (!continuity) return null;
  const weeks = (continuity.weeks || []).map((week) => ({
    cells: week.map((day) => (day === null ? 'future' : day ? 'on' : 'off')),
  }));
  const all = weeks.flatMap((w) => w.cells);
  const diff = continuity.minutes_this_week - continuity.minutes_last_week;
  return {
    weekdays: WEEKDAYS,
    weeks,
    activeDays: all.filter((c) => c === 'on').length,
    pastDays: all.filter((c) => c !== 'future').length,
    streak: continuity.streak_days > 0 ? `Chuỗi ngày học hiện tại: ${continuity.streak_days} ngày.` : 'Hôm nay chưa có chuỗi ngày học.',
    minutes: `Tuần này ${continuity.minutes_this_week} phút, tuần trước ${continuity.minutes_last_week} phút (${diff >= 0 ? 'tăng' : 'giảm'} ${Math.abs(diff)} phút).`,
  };
}

/** @returns {{ counts: { label: string, value: number }[], undecided: string, open: any[], overdue: any[] } | null} */
export function assignedView(assigned) {
  if (!assigned) return null;
  return {
    counts: [
      { label: 'nộp đúng hạn', value: assigned.on_time },
      { label: 'nộp trễ', value: assigned.late },
      { label: 'quá hạn chưa nộp', value: assigned.missing },
    ],
    undecided: assigned.undecided ? `${assigned.undecided} bài của buổi học chưa xác định được đã nộp hay chưa, không tính vào số trên.` : '',
    open: assigned.open || [],
    overdue: assigned.overdue || [],
  };
}

/** "Hạn 19/11/2026", or "Không có hạn". */
export function dueText(iso) {
  return iso ? `Hạn ${formatDay(iso)}` : 'Không có hạn';
}

/**
 * FR-024 block 5 as rows (the G03 chart is not in this stack yet): one row per series.
 * A series with no point says so; a line needs at least two points.
 * @returns {{ series: { label: string, points: string }[], milestones: string } | null}
 */
export function scoresView(scores) {
  if (!scores) return null;
  const band = (list) => (list || []).map((p) => `${p.band.toFixed(1)}${p.at ? ` (${formatDay(p.at)})` : ''}`);
  const grammar = (scores.grammar || []).map((p) => `${p.lesson_no ? `B${p.lesson_no} ` : ''}${p.pct}%`);
  const line = (items) => (items.length ? items.join(' · ') : 'Chưa có bài đã trả');
  return {
    series: [
      { label: 'Bài ngữ pháp (% câu đúng)', points: line(grammar) },
      { label: 'Writing', points: line(band(scores.writing)) },
      { label: 'Speaking', points: line(band(scores.speaking)) },
      { label: 'Thi thử Overall', points: line(band(scores.mock)) },
    ],
    milestones: scores.milestones === null || scores.milestones === undefined
      ? `Mốc giữa kỳ, cuối kỳ: ${NOT_YET}.`
      : scores.milestones.length ? `Mốc: ${scores.milestones.map((m) => `${m.label} ${formatDay(m.at)}`).join(' · ')}.` : '',
  };
}

/**
 * The right column: due notes (G09-T35), courses and credits (G04). No source yet → "chưa có".
 * FR-056: carried credits are one more line, with their own end date.
 * @returns {{ dueNotes: string, notes: { body?: string }[], courses: string, credits: string, carried: string }}
 */
export function sideView(side) {
  const s = side || {};
  const notes = Array.isArray(s.due_notes) ? s.due_notes : null;
  return {
    dueNotes: notes === null ? `Việc đã hẹn: ${NOT_YET}.` : notes.length ? '' : 'Không có việc đã hẹn tới hạn.',
    notes: notes || [],
    courses: Array.isArray(s.courses)
      ? (s.courses.length ? s.courses.map((c) => c.title || c.name || c.code).join(', ') : 'Không có khoá')
      : `${NOT_YET} (cần dữ liệu khoá học)`,
    credits: typeof s.credits_left === 'number' ? `${s.credits_left} lượt` : `${NOT_YET} (cần dữ liệu khoá học)`,
    carried: s.credits_carried
      ? `trong đó ${s.credits_carried.amount} lượt chuyển từ khoá trước, dùng tới ${formatDay(s.credits_carried.expires_at)}`
      : '',
  };
}

/**
 * Right column courses and credits from G04 (`GET /admin/users/{id}/access`
 * and `GET /admin/users/{id}/credits`; mục 136 · D-474).
 * Reuses `balanceCards` so a legacy class code without a credit pool keeps
 * `balance: null` and is never displayed as 0.
 * @param {any} access
 * @param {any} credits
 * @param {string} [learnerRef]
 * @param {string | null} [userId]
 */
export function learnerCreditsSide(access, credits, learnerRef = '', userId = null, now = Date.now()) {
  const cards = balanceCards(access, now);
  const courses = cards.map((card) => {
    const statusText = card.balance === null && card.notStarted && card.startsAt
      ? `Chưa bắt đầu · từ ${card.startsAt}`
      : card.stateText;
    const usableText = card.usableFrom ? `dùng được từ ${card.usableFrom}` : '';
    return {
      key: card.key,
      title: card.title,
      text: [card.title, statusText, usableText, card.expires].filter(Boolean).join(' · '),
      balance: card.balance,
      balanceText: card.balance === null ? 'Không có kho lượt' : `${card.balance.toLocaleString('vi-VN')} lượt`,
      carryText: card.carryText,
    };
  });
  const carried = cards
    .filter((card) => card.carryText)
    .map((card) => (cards.length > 1 ? `${card.title}: ${card.carryText}` : card.carryText));
  const rawBalance = credits && typeof credits.balance === 'number' && Number.isFinite(credits.balance)
    ? credits.balance
    : null;
  const legacyOnly = cards.length > 0 && cards.every((card) => card.balance === null);
  let creditsText;
  if (legacyOnly && (rawBalance === null || rawBalance === 0)) {
    creditsText = 'Không có kho lượt';
  } else if (rawBalance === null) {
    creditsText = 'Chưa có';
  } else {
    creditsText = `${rawBalance.toLocaleString('vi-VN')} lượt`;
  }
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  let creditsHref = null;
  if (cleanUserId) {
    const cleanRef = typeof learnerRef === 'string' ? learnerRef.trim() : '';
    const hrefRef = userIdFromRef(cleanRef) === cleanUserId.toLowerCase() ? cleanRef : `u-${cleanUserId}`;
    creditsHref = `/admin/credits?ref=${encodeURIComponent(hrefRef)}`;
  }
  return {
    courses,
    emptyCoursesText: courses.length ? '' : 'Không có khoá',
    creditsBalance: legacyOnly && (rawBalance === null || rawBalance === 0) ? null : rawBalance,
    creditsText,
    carried,
    creditsHref,
  };
}

/** The read-failure line above a block, from `sources_failed`. */
export function failedText(sourcesFailed) {
  const names = (sourcesFailed || []).map((s) => BLOCK_LABEL[s] || s);
  return names.length ? `Chưa đọc được: ${names.join(', ')}. Các khối khác vẫn đúng.` : '';
}

// ── Khoá và quyền: role change and danger zone (FR-033; G09-T11b) ────────────

/** The roles `PATCH /admin/users/{id}/role` accepts, in Vietnamese. */
export const ROLE_OPTIONS = [
  { value: 'student', label: 'Học viên' },
  { value: 'instructor', label: 'Giảng viên' },
  { value: 'admin', label: 'Quản trị viên' },
];

/** `user` is the role of an account that signed up on its own: a learner too. */
export function roleLabel(role) {
  if (role === 'user') return 'Học viên (tự đăng ký)';
  return ROLE_OPTIONS.find((o) => o.value === role)?.label || (role ? String(role) : 'Chưa rõ');
}

/**
 * Why the role cannot be changed here, or '' when it can.
 * @returns {string}
 */
export function roleChangeBlocked(account, selfId) {
  if (!account) return 'Người này chưa có tài khoản, nên chưa có vai trò để đổi.';
  if (selfId && account.user_id === selfId) return 'Không đổi vai trò của chính mình ở đây.';
  // No block on is_active: for a learner it is the activation flag, not a
  // suspension (users.suspended_at, mig 336). The role route refuses a
  // suspended account itself (account_suspended) and the dialog shows why.
  return '';
}

const STAFF = new Set(['admin', 'instructor']);
/** The confirm line: what changes, and that taking staff rights away signs the person out. */
export function roleConfirmText(name, from, to) {
  const out = `Đổi vai trò của ${name} từ ${roleLabel(from)} sang ${roleLabel(to)}?`;
  if (STAFF.has(from) && !STAFF.has(to)) return `${out} Mọi phiên đăng nhập của người này bị thu hồi ngay. Thay đổi ghi vào nhật ký bảo mật.`;
  if (to === 'admin') return `${out} Người này sẽ vào được toàn bộ khu quản trị. Thay đổi ghi vào nhật ký bảo mật.`;
  return `${out} Thay đổi ghi vào nhật ký bảo mật.`;
}

/**
 * The answer of the role change, said truthfully: a revocation that failed is a warning, not a success.
 * @returns {{ kind: 'success' | 'error', text: string }}
 */
export function roleResultText(response, to, userId) {
  if (response?.ok !== true || response.id !== userId || response.role !== to || typeof response.changed !== 'boolean') {
    throw new Error('Chưa nhận được xác nhận đổi vai trò từ máy chủ. Kiểm tra hồ sơ trước khi thử lại.');
  }
  // Checked first: a retried demotion can answer changed:false with
  // sessions_revoked:false (the route retries revocation when the role
  // already matches), and that failure must not read as "nothing changed".
  if (response.sessions_revoked === false) {
    const head = response.changed === false ? `Vai trò đã là ${roleLabel(to)}` : `Đã đổi vai trò sang ${roleLabel(to)}`;
    return { kind: 'error', text: `${head} nhưng chưa thu hồi được phiên đăng nhập. Thu hồi phiên ở trang Người dùng.` };
  }
  if (!response.changed) return { kind: 'success', text: `Vai trò đã là ${roleLabel(to)}; không có gì thay đổi.` };
  return { kind: 'success', text: `Đã đổi vai trò sang ${roleLabel(to)}.` };
}

/** A refused role change keeps the API's own sentence (last admin, suspended, step-up not done). */
export function roleErrorText(caught) {
  const err = /** @type {any} */ (caught) || {};
  // A factor added or changed under 24 h ago: a fresh code does not help,
  // so the server's sentence (with the wait) is shown as is (FR-020a).
  if (err.code === 'step_up_required' && err.reason === 'new_factor_cooloff') {
    return `Chưa đổi vai trò: ${err.message || 'cần chờ hết thời gian chờ sau khi đổi mã hai bước.'}`;
  }
  if (err.code === 'step_up_required') return 'Chưa đổi vai trò: cần xác minh mã hai bước. Bấm Đổi vai trò lần nữa để nhập mã.';
  return `Chưa đổi vai trò: ${err.message || 'lỗi không xác định'}`;
}

/** "Gỡ khỏi lớp" confirm: what goes and what stays (CHUAN-ADMIN vùng nguy hiểm). */
export function removeConfirmText(name, cohortName) {
  return `Gỡ ${name} khỏi lớp ${cohortName}? Người này không nhận bài giao mới và không có trong bảng điểm của lớp. Quyền khoá học và lịch sử bài làm giữ nguyên. Thêm lại được từ trang Lớp; bài giao trong thời gian bị gỡ không tự giao lại.`;
}

// ── Nhật ký hệ thống (ADMINIA-0074 FR-027; mục 119 PR 1) ─────────────────────

/** All eight log sources declared by GET /admin/learners/{ref}/log. */
export const LOG_SOURCES = [
  'access_code',
  'security',
  'class',
  'role',
  'entitlement',
  'credit',
  'order',
  'goal',
];

/** @type {Record<string, string>} */
export const LOG_SOURCE_LABEL = {
  access_code: 'Mã kích hoạt',
  security: 'Bảo mật',
  class: 'Lớp học',
  role: 'Vai trò',
  entitlement: 'Quyền học',
  credit: 'Lượt chấm AI',
  order: 'Đơn đăng ký',
  goal: 'Mục tiêu',
};

/** @param {string | null | undefined} source */
export function logSourceLabel(source) {
  if (!source) return 'Không rõ';
  return LOG_SOURCE_LABEL[source] || String(source);
}

const VN_LOG_TIME = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** Format a UTC ISO timestamp in Asia/Ho_Chi_Minh (HH:mm DD/MM/YYYY in vi-VN). */
export function formatLogTime(iso) {
  if (!iso) return 'Không rõ';
  const parsed = Date.parse(String(iso));
  if (Number.isNaN(parsed)) return 'Không rõ';
  return VN_LOG_TIME.format(new Date(parsed));
}

/**
 * Normalize GET /admin/learners/{ref}/log payload.
 * Never turns unavailable or failed sources into an "empty history" claim.
 * @param {any} raw
 */
export function normalizeLearnerLog(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const rawItems = Array.isArray(data.items) ? data.items : [];
  const items = rawItems
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry, idx) => {
      const source = typeof entry.source === 'string' ? entry.source : '';
      const id = entry.id !== undefined && entry.id !== null ? String(entry.id) : `${idx}`;
      const at = typeof entry.at === 'string' ? entry.at : '';
      const rawActor = typeof entry.actor_name === 'string' ? entry.actor_name.trim() : '';
      return {
        key: `${source}:${id}`,
        id,
        at,
        atLabel: formatLogTime(at),
        actorName: rawActor || 'Không rõ',
        source,
        sourceLabel: logSourceLabel(source),
        text: typeof entry.text === 'string' ? entry.text : '',
      };
    });
  return {
    items,
    nextCursor: typeof data.next_cursor === 'string' && data.next_cursor ? data.next_cursor : null,
    sourcesFailed: Array.isArray(data.sources_failed)
      ? data.sources_failed.filter((s) => typeof s === 'string' && s)
      : [],
    sourcesUnavailable: Array.isArray(data.sources_unavailable)
      ? data.sources_unavailable.filter((s) => typeof s === 'string' && s)
      : [],
  };
}

/** Warning line for `sources_failed` in the log tab. */
export function logFailedText(sourcesFailed) {
  const names = (sourcesFailed || []).map((s) => (s === 'actors' ? 'Người thực hiện' : logSourceLabel(s)));
  return names.length ? `Chưa đọc được: ${names.join(', ')}.` : '';
}

/** Note line for `sources_unavailable` in the log tab (never says "no changes"). */
export function logUnavailableText(sourcesUnavailable) {
  const names = (sourcesUnavailable || []).map((s) => logSourceLabel(s));
  return names.length ? `Chưa có dữ liệu cho: ${names.join(', ')}.` : '';
}

// ── Học tập tab (ADMINIA-0074 FR-025; mục 119 PR 2) ─────────────────────────

export const ATTEMPT_SKILLS = ['speaking', 'writing', 'reading', 'listening', 'mock'];

/** @type {Record<string, string>} */
export const ATTEMPT_SKILL_LABEL = {
  speaking: 'Speaking',
  writing: 'Writing',
  reading: 'Reading',
  listening: 'Listening',
  mock: 'Thi thử',
};

export const ATTEMPT_STATES = ['in_progress', 'submitted', 'done', 'failed', 'abandoned', 'other'];

/** @type {Record<string, string>} */
export const ATTEMPT_STATE_LABEL = {
  in_progress: 'Đang làm',
  submitted: 'Đã nộp, chờ kết quả',
  done: 'Đã có kết quả',
  failed: 'Lỗi chấm',
  abandoned: 'Đã bỏ',
  other: 'Khác',
};

/** @param {string | null | undefined} skill */
export function attemptSkillLabel(skill) {
  if (!skill) return 'Không rõ';
  return ATTEMPT_SKILL_LABEL[skill] || String(skill);
}

/** @param {string | null | undefined} state */
export function attemptStateLabel(state) {
  if (!state) return 'Khác';
  return ATTEMPT_STATE_LABEL[state] || String(state);
}

/** @param {string | null | undefined} skill */
export function attemptActionLabel(skill) {
  return skill === 'mock' ? 'Mở danh sách chấm' : 'Mở';
}

/** @type {Record<string, string>} */
const ATTEMPT_SOURCE_LABEL = {
  ...ATTEMPT_SKILL_LABEL,
  writing_repeated_errors: 'Lỗi lặp lại ở Writing',
  weak_grammar_groups: 'Nhóm ngữ pháp yếu 30 ngày',
};

/** Warning line for `sources_failed` in the Học tập tab. */
export function attemptsFailedText(sourcesFailed) {
  const names = (sourcesFailed || []).map((s) => ATTEMPT_SOURCE_LABEL[s] || String(s));
  return names.length ? `Chưa đọc được: ${names.join(', ')}.` : '';
}

/**
 * Normalize GET /admin/learners/{ref}/attempts payload.
 * Validates `open_href` via `internalHref` so unsafe targets never render a link.
 * @param {any} raw
 */
export function normalizeLearnerAttempts(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const rawItems = Array.isArray(data.items) ? data.items : [];
  const items = rawItems
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry, idx) => {
      const skill = typeof entry.skill === 'string' ? entry.skill : '';
      const id = entry.id !== undefined && entry.id !== null ? String(entry.id) : `${idx}`;
      const state = typeof entry.state === 'string' ? entry.state : 'other';
      const submittedAt = typeof entry.submitted_at === 'string' ? entry.submitted_at : '';
      const resultText = typeof entry.result_text === 'string' && entry.result_text.trim()
        ? entry.result_text.trim()
        : '—';
      const openHref = typeof entry.open_href === 'string' ? internalHref(entry.open_href) : null;
      return {
        key: `${skill}:${id}`,
        id,
        skill,
        skillLabel: attemptSkillLabel(skill),
        kind: typeof entry.kind === 'string' ? entry.kind : '',
        title: typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : attemptSkillLabel(skill),
        state,
        stateLabel: attemptStateLabel(state),
        resultText,
        submittedAt,
        submittedLabel: submittedAt ? formatLogTime(submittedAt) : '—',
        openHref,
        actionLabel: attemptActionLabel(skill),
      };
    });
  const writingRepeatedErrors = Array.isArray(data.writing_repeated_errors)
    ? data.writing_repeated_errors
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({
        mistakeType: typeof entry.mistake_type === 'string' ? entry.mistake_type : '',
        count: typeof entry.count === 'number' ? entry.count : 0,
        criterion: typeof entry.criterion === 'string' && entry.criterion ? entry.criterion : null,
      }))
    : null;
  const weakGrammarGroups = Array.isArray(data.weak_grammar_groups)
    ? data.weak_grammar_groups
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({
        tag: typeof entry.tag === 'string' ? entry.tag : '',
        labelVi: typeof entry.label_vi === 'string' ? entry.label_vi : '',
        category: typeof entry.category === 'string' ? entry.category : '',
        occurrenceCount: typeof entry.occurrence_count === 'number' ? entry.occurrence_count : 0,
        lastSeenAt: typeof entry.last_seen_at === 'string' ? entry.last_seen_at : null,
      }))
    : null;
  return {
    items,
    nextCursor: typeof data.next_cursor === 'string' && data.next_cursor ? data.next_cursor : null,
    writingRepeatedErrors,
    weakGrammarGroups,
    sourcesFailed: Array.isArray(data.sources_failed)
      ? data.sources_failed.filter((s) => typeof s === 'string' && s)
      : [],
  };
}

// ── Ghi chú chăm sóc tab (ADMINIA-0074 FR-032; mục 425; mig 442) ────────────

export const CARE_NOTE_BODY_MAX = 4000;
export const CARE_NOTE_ACTION_MAX = 500;
export const CARE_NOTES_UNAVAILABLE_TEXT = 'Chưa mở được ghi chú chăm sóc trên môi trường này.';
export const CARE_NOTE_SAVED_UNREADABLE_TEXT = 'Đã lưu thay đổi nhưng chưa đọc lại được. Tải lại trang, đừng gửi lại.';
export const CARE_NOTE_UNCERTAIN_TEXT = 'Chưa chắc đã lưu, xem danh sách trước khi gửi lại.';

/** Current Vietnam calendar day (`YYYY-MM-DD`, UTC+7). */
export function vnTodayIso(now = new Date()) {
  return new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
}

/** Format `YYYY-MM-DD` as `DD/MM` (or `''` if empty/invalid). */
export function formatDayMonth(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}` : '';
}

/** True when an open non-initial care note is due on or before today in Vietnam time. */
export function isCareNoteDue(note, now = new Date()) {
  if (!note || note.isInitial || note.doneAt || !note.dueOn) return false;
  return String(note.dueOn).slice(0, 10) <= vnTodayIso(now);
}

/**
 * Normalize GET /admin/learners/{ref}/care-notes payload.
 * Never logs or mutates note contents.
 * @param {any} raw
 * @param {Date} [now]
 */
export function normalizeCareNotes(raw, now = new Date()) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const rawItems = Array.isArray(data.items) ? data.items : [];
  const items = rawItems
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry, idx) => {
      const id = typeof entry.id === 'string' && entry.id ? entry.id : null;
      const isInitial = Boolean(entry.is_initial);
      const dueOn = typeof entry.due_on === 'string' && entry.due_on ? entry.due_on.slice(0, 10) : null;
      const doneAt = typeof entry.done_at === 'string' && entry.done_at ? entry.done_at : null;
      const rawAuthor = typeof entry.author_name === 'string' ? entry.author_name.trim() : '';
      const rawAction = typeof entry.next_action === 'string' ? entry.next_action.trim() : '';
      const note = {
        key: id ?? (isInitial ? `initial:${idx}` : `row:${idx}`),
        id,
        authorName: rawAuthor || 'Không rõ',
        createdAt: typeof entry.created_at === 'string' ? entry.created_at : null,
        createdLabel: entry.created_at ? formatLogTime(entry.created_at) : '—',
        body: typeof entry.body === 'string' ? entry.body : '',
        nextAction: rawAction || null,
        dueOn,
        dueLabel: dueOn ? formatDayMonth(dueOn) : '',
        doneAt,
        doneLabel: doneAt ? formatLogTime(doneAt) : '',
        isInitial,
        editable: !isInitial && Boolean(id) && Boolean(entry.editable),
        isDue: false,
      };
      note.isDue = isCareNoteDue(note, now);
      return note;
    });
  return { items };
}

/**
 * Classify errors from care-notes routes without echoing note body content.
 * @param {unknown} caught
 * @param {'read' | 'create' | 'patch' | 'delete'} action
 */
export function classifyCareNoteError(caught, action) {
  const err = /** @type {any} */ (caught && typeof caught === 'object' ? caught : {});
  const rawStatus = err.status;
  const status = rawStatus === null || rawStatus === undefined || rawStatus === '' ? NaN : Number(rawStatus);
  const hasHttpStatus = Number.isInteger(status) && status >= 100 && status <= 599;
  const detail = err.detail;
  const detailObj = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : null;
  const code = typeof err.code === 'string'
    ? err.code
    : (typeof err.error_code === 'string'
      ? err.error_code
      : (typeof detailObj?.code === 'string'
        ? detailObj.code
        : (typeof detailObj?.error_code === 'string' ? detailObj.error_code : null)));
  const serverMessage = typeof detailObj?.message === 'string' && detailObj.message.trim()
    ? detailObj.message.trim()
    : (typeof err.message === 'string' && err.message.trim() ? err.message.trim() : '');

  if (status === 503) {
    if (action === 'read') {
      return {
        kind: 'unavailable',
        text: CARE_NOTES_UNAVAILABLE_TEXT,
        fieldErrors: /** @type {Record<string, string>} */ ({}),
      };
    }
    if (code === 'care_notes_unavailable') {
      return {
        kind: 'unavailable',
        text: serverMessage || CARE_NOTES_UNAVAILABLE_TEXT,
        fieldErrors: /** @type {Record<string, string>} */ ({}),
      };
    }
    if (code === 'care_note_saved_unreadable') {
      return {
        kind: 'saved_unreadable',
        text: serverMessage || CARE_NOTE_SAVED_UNREADABLE_TEXT,
        fieldErrors: /** @type {Record<string, string>} */ ({}),
      };
    }
    // Any other write 503 (e.g. internal_error or missing code) is uncertain:
    // keep the admin's typed text open, do not lock resend, reload the list,
    // and never claim the note was saved.
    return {
      kind: 'uncertain',
      text: CARE_NOTE_UNCERTAIN_TEXT,
      fieldErrors: /** @type {Record<string, string>} */ ({}),
    };
  }

  if ((status === 409 && code === 'note_locked') || (status === 404 && code === 'note_not_found')) {
    return {
      kind: 'reload',
      text: serverMessage || (status === 404 ? 'Không tìm thấy ghi chú này.' : 'Ghi chú hiện không thể sửa hoặc xoá.'),
      fieldErrors: /** @type {Record<string, string>} */ ({}),
    };
  }

  if (status === 422) {
    /** @type {Record<string, string>} */
    const fieldErrors = {};
    if (Array.isArray(detail)) {
      for (const item of detail) {
        const loc = Array.isArray(item?.loc) ? String(item.loc[item.loc.length - 1] || '') : '';
        if (loc === 'body') fieldErrors.body = 'Nội dung ghi chú không hợp lệ (1–4.000 ký tự).';
        else if (loc === 'next_action') fieldErrors.next_action = 'Việc tiếp theo tối đa 500 ký tự.';
        else if (loc === 'due_on') fieldErrors.due_on = 'Ngày hẹn không hợp lệ (YYYY-MM-DD).';
      }
    }
    return {
      kind: 'validation',
      text: Object.keys(fieldErrors).length ? '' : (serverMessage || 'Dữ liệu ghi chú chưa hợp lệ.'),
      fieldErrors,
    };
  }

  if (action === 'create' && !hasHttpStatus) {
    // A network/timeout failure has no HTTP status, so the first POST may have
    // committed on the server: reload the list without locking or clearing the draft.
    return {
      kind: 'reload',
      text: serverMessage
        ? `${serverMessage} Kiểm tra danh sách ghi chú trước khi gửi lại.`
        : 'Không thực hiện được thao tác. Kiểm tra danh sách ghi chú trước khi gửi lại.',
      fieldErrors: /** @type {Record<string, string>} */ ({}),
    };
  }

  return {
    kind: 'error',
    text: serverMessage || 'Không thực hiện được thao tác. Thử lại sau.',
    fieldErrors: /** @type {Record<string, string>} */ ({}),
  };
}
