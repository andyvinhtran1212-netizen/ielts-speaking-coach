// Pure logic of the new Today page (LEARNERCORE-0063 T14). Kept out of the
// `.tsx` tree so `node --test` checks the real behaviour, like
// `home-metrics.mjs` and `my-class-model.mjs`.
//
// The page never derives `state`/`banner` itself (FR-019): it reads what
// `GET /api/student/today` returns and only turns it into copy.

import { enrollHref } from './commerce-model.mjs';
import { courseLabel } from './course-label.mjs';
import { normalizeClassAssignment } from './my-class-model.mjs';

const STATES = new Set(['learning', 'first_day', 'order_pending', 'no_course']);
const BANNERS = new Set(['expiring', 'expired', 'out_of_credits', 'credits_upcoming']);
const ORDER_STATUSES = new Set(['awaiting_transfer', 'transfer_reported', 'needs_info']);
const RESUME_KINDS = new Set(['speaking', 'reading', 'listening', 'dictation', 'writing']);
const RESULT_KINDS = new Set(['writing', 'speaking']);
const RETURNING_SKILLS = new Set(['speaking', 'reading', 'listening', 'writing']);
const SKILL_HUBS = {
  speaking: '/speaking',
  reading: '/reading',
  listening: '/listening',
  writing: '/writing',
};

function objectOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}
function countOf(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}
function listOf(value) {
  return Array.isArray(value) ? value : [];
}
/** Same-origin path only: a block never links off-site or to `javascript:`. */
export function safePath(value) {
  const path = textOf(value);
  return path.startsWith('/') && !path.startsWith('//') && !path.includes('\\') ? path : null;
}

function normalizeResume(value) {
  const row = objectOf(value);
  const href = safePath(row?.href);
  const title = textOf(row?.title);
  if (!row || !RESUME_KINDS.has(row.kind) || !href || !title) return null;
  const progress = objectOf(row.progress);
  const done = countOf(progress?.done);
  const total = countOf(progress?.total);
  return {
    kind: row.kind, title, href,
    progress: done !== null && total ? { done, total } : null,
    classDueAt: textOf(row.class_due_at) || null,
    classClosed: typeof row.class_closed === 'boolean' ? row.class_closed : null,
  };
}

export function normalizeTodayResume(value) {
  const row = objectOf(value);
  if (!row || !Array.isArray(row.resume) || !Array.isArray(row.degraded)) return null;
  return {
    resume: row.resume.map(normalizeResume).filter(Boolean),
    degraded: row.degraded.includes('resume'),
  };
}

function normalizeResult(value) {
  const row = objectOf(value);
  const href = safePath(row?.href);
  const title = textOf(row?.title);
  const key = textOf(row?.key);
  if (!row || !RESULT_KINDS.has(row.kind) || !href || !title || !key) return null;
  return { kind: row.kind, title, href, key, returnedAt: textOf(row.returned_at) };
}

function normalizeGoal(value) {
  const row = objectOf(value);
  const band = typeof row?.target_band === 'number' && Number.isFinite(row.target_band)
    && row.target_band > 0 && row.target_band <= 9 ? row.target_band : null;
  if (band === null) return null;
  return { targetBand: band, weeksLeft: countOf(row.weeks_left) };
}

function normalizeCredits(value) {
  const row = objectOf(value);
  const total = countOf(row?.total);
  if (total === null) return null;
  const byKind = objectOf(row.by_kind) || {};
  const rows = [];
  const online = countOf(byKind.online);
  const klass = countOf(byKind.class);
  if (online !== null) rows.push({ kind: 'online', remaining: online });
  if (klass !== null) rows.push({ kind: 'class', remaining: klass });
  const upcomingBalance = countOf(row.upcoming_balance) ?? 0;
  const upcomingFrom = upcomingBalance > 0 ? textOf(row.upcoming_from) || null : null;
  const rawBySkill = objectOf(row.by_skill);
  const bySkill = rawBySkill && countOf(rawBySkill.writing) !== null && countOf(rawBySkill.speaking) !== null
    ? { writing: countOf(rawBySkill.writing), speaking: countOf(rawBySkill.speaking) }
    : null;
  const skillTotal = countOf(row.skill_total);
  return { total, rows, bySkill, skillTotal, upcomingBalance, upcomingFrom };
}

function normalizeOrder(value) {
  const row = objectOf(value);
  const code = textOf(row?.order_code);
  if (!row || !code || !ORDER_STATUSES.has(row.status)) return null;
  return {
    code,
    status: row.status,
    productTitle: textOf(row.product_title) || null,
    supplementBy: textOf(row.supplement_by) || null,
  };
}

function normalizeAccessItem(value) {
  const row = objectOf(value);
  if (!row) return null;
  return {
    kind: textOf(row.kind) || null,
    state: textOf(row.state) || null,
    title: textOf(row.title) || null,
    productSlug: textOf(row.product_slug) || null,
    expiresAt: textOf(row.expires_at) || null,
    daysLeft: countOf(row.days_left),
    canRenew: row.can_renew === true,
  };
}

function normalizeReturning(value) {
  const row = objectOf(value);
  const daysAway = countOf(row?.days_away);
  const lastDay = textOf(row?.last_day);
  if (!row || daysAway === null || daysAway < 7 || !lastDay) return null;
  const rawLast = objectOf(row.last);
  let last = null;
  if (rawLast && RETURNING_SKILLS.has(rawLast.skill) && textOf(rawLast.title)) {
    last = {
      skill: rawLast.skill,
      title: textOf(rawLast.title),
      reviewHref: safePath(rawLast.review_href),
    };
  }
  return { daysAway, lastDay, last };
}

function isDegraded(degraded, key) {
  if (degraded instanceof Set) return degraded.has(key);
  if (Array.isArray(degraded)) return degraded.includes(key);
  return false;
}

/**
 * Single next-step CTA for returning learners (TODAY-RETURNING-1 / D-235):
 * assigned[0] -> resume[0] -> next_lesson -> skill hub of last.skill (or /practice).
 */
export function returningNextAction(today) {
  const assigned = listOf(today?.assigned);
  if (!isDegraded(today?.degraded, 'assigned') && assigned.length > 0) {
    return { kind: 'assigned', label: 'Làm bài được giao', item: assigned[0] };
  }
  const resume = listOf(today?.resume);
  if (resume.length > 0 && resume[0]?.href) {
    return { kind: 'link', label: 'Tiếp tục bài đang dở', href: resume[0].href };
  }
  if (today?.nextLesson?.href) {
    return { kind: 'link', label: lessonActionCopy(today.nextLesson), href: today.nextLesson.href };
  }
  const skill = today?.returning?.last?.skill;
  if (skill && SKILL_HUBS[skill]) {
    return { kind: 'link', label: `Luyện ${skill[0].toUpperCase()}${skill.slice(1)}`, href: SKILL_HUBS[skill] };
  }
  return { kind: 'link', label: 'Luyện tập', href: '/practice' };
}

function normalizeRepeatError(value) {
  const row = objectOf(value);
  const label = textOf(row?.label);
  const count = countOf(row?.count);
  const of = countOf(row?.of);
  const total = countOf(row?.total_errors);
  if (!row || !label || !count || !of || total === null) return null;
  return {
    label, count, of, totalErrors: total, reviewHref: safePath(row.review_href),
    practiceUnread: row.practice_events_unavailable === true,
  };
}

function normalizeNextLesson(value) {
  const row = objectOf(value);
  const href = safePath(row?.href);
  const title = textOf(row?.title);
  if (!row || !href || !title) return null;
  return {
    courseName: textOf(row.course_name) || null,
    stageNo: countOf(row.stage_no),
    lessonNo: countOf(row.lesson_no),
    lessonCount: countOf(row.lesson_count),
    title,
    videoSeconds: countOf(row.video_seconds),
    practiceItems: countOf(row.practice_items),
    resumeSeconds: countOf(row.resume_seconds),
    href,
  };
}

function normalizeCompletedCourse(value) {
  const row = objectOf(value);
  const courseName = textOf(row?.course_name);
  if (!row || !courseName) return null;
  return {
    courseCode: textOf(row.course_code) || null,
    courseName,
    lessonCount: countOf(row.lesson_count),
    href: safePath(row.href) || '/course',
  };
}

function normalizeMockExam(value) {
  const row = objectOf(value);
  const href = safePath(row?.href);
  const title = textOf(row?.title);
  if (!row || !href || !title) return null;
  return {
    title,
    href,
    state: textOf(row.state),
    closesAt: textOf(row.closes_at) || null,
    hasSittingInProgress: row.has_sitting_in_progress === true,
  };
}

/**
 * Strict boundary for `GET /api/student/today`. `null` = the response is not
 * the contract (the page shows its error notice). Rows inside a list that do
 * not match are dropped; `assigned` rows stay raw for `my-class-model`.
 */
export function normalizeToday(value) {
  const row = objectOf(value);
  if (!row || !STATES.has(row.state)) return null;
  if (row.banner != null && !BANNERS.has(row.banner)) return null;
  const degraded = listOf(row.degraded).filter((item) => typeof item === 'string');
  const cursor = objectOf(row.new_results_cursor);
  const nextLesson = normalizeNextLesson(row.next_lesson);
  const newResults = listOf(row.new_results).map(normalizeResult).filter(Boolean);
  const seenKeys = new Set(listOf(row.new_results).filter((item) => objectOf(item)?.seen === true).map((item) => item.key));
  return {
    name: textOf(objectOf(row.student)?.name),
    state: row.state,
    // null when an older backend does not send it: keep the class copy.
    hasClass: typeof row.has_class === 'boolean' ? row.has_class : null,
    banner: row.banner ?? null,
    nextLesson,
    completedCourse: nextLesson ? null : normalizeCompletedCourse(row.completed_course),
    assigned: listOf(row.assigned),
    dueSoon: countOf(row.assigned_due_soon) ?? 0,
    dueLater: countOf(row.assigned_due_later) ?? 0,
    overdueOld: countOf(row.assigned_overdue_old) ?? 0,
    resume: listOf(row.resume).map(normalizeResume).filter(Boolean),
    access: listOf(row.access).map(normalizeAccessItem).filter(Boolean),
    credits: normalizeCredits(row.credits),
    orders: listOf(row.orders_open).map(normalizeOrder).filter(Boolean),
    goal: normalizeGoal(row.goal),
    newResults,
    // The rows not scrolled to yet. The server also sends the latest seen ones
    // (item 749); a backend that does not say `seen` yet only sends unseen rows.
    unseenKeys: newResults.map((result) => result.key).filter((key) => !seenKeys.has(key)),
    seenCursor: textOf(cursor?.seen_until) && textOf(cursor?.seen_key)
      ? { seen_until: textOf(cursor.seen_until), seen_key: textOf(cursor.seen_key) } : null,
    repeatError: normalizeRepeatError(row.repeat_error),
    returning: normalizeReturning(row.returning),
    trialTodayLeft: countOf(row.trial_today_left),
    mockExams: listOf(row.mock_exams).map(normalizeMockExam).filter(Boolean),
    degraded: new Set(degraded),
  };
}

// What each `degraded` name empties in the answer.
const TODAY_PARTS = {
  assigned: ['assigned', 'dueSoon', 'dueLater', 'overdueOld'],
  resume: ['resume'],
  goal: ['goal'],
  new_results: ['newResults', 'seenCursor', 'unseenKeys'],
  access: ['access', 'credits', 'orders'],
  course_state: ['nextLesson', 'completedCourse'],
  returning: ['returning'],
};
// The server works these out from three parts together: one of them failing can
// turn a class learner into "no course".
const STATE_PARTS = ['access', 'assigned', 'course_state'];
const STATE_FIELDS = ['state', 'banner', 'hasClass', 'trialTodayLeft'];

/** True when a part behind `state` was not read, so "no_course" may be wrong. */
export function stateUnread(today) {
  return STATE_PARTS.some((part) => today.degraded.has(part));
}

/**
 * Item 615: a quiet re-read laid over the page on screen, part by part. A part
 * that failed this time keeps what is shown; every other part is the new one.
 * The results are the server's list as it is: it keeps the latest seen ones
 * itself (item 749), at most two unseen and two seen (spec 0063 FR-025), so rows
 * held over here would pile up past that and outlive their three days.
 */
export function mergeToday(shown, fresh) {
  const merged = { ...fresh, degraded: new Set(fresh.degraded) };
  const keeps = (part) => fresh.degraded.has(part) && !shown.degraded.has(part);
  const keep = (fields) => { for (const field of fields) merged[field] = shown[field]; };
  for (const [part, fields] of Object.entries(TODAY_PARTS)) {
    if (!keeps(part)) continue;
    keep(fields);
    merged.degraded.delete(part);
  }
  if (STATE_PARTS.some(keeps)) keep(STATE_FIELDS);
  if (!fresh.degraded.has('new_results')) {
    const had = new Set(shown.newResults.map((result) => result.key));
    // An answer that left before "seen" was saved still sends the seen rows.
    merged.unseenKeys = fresh.unseenKeys.filter((key) => !had.has(key) || shown.unseenKeys.includes(key));
  }
  return merged;
}

/** N of FR-020: due-soon assigned work (counted before the cap) + the next course lesson. */
export function todayCount(today) {
  return today.dueSoon + (today.nextLesson ? 1 : 0);
}

/** FR-020 heading; never "0 việc". */
export function headingCopy(name, count) {
  const who = name || 'bạn';
  return count > 0 ? `Chào ${who}. Hôm nay bạn có ${count} việc.` : 'Hôm nay không có bài đến hạn.';
}

/**
 * TODAY-V2-DEGRADED-HEADING-1 (D-631): the heading claims a count, or "nothing
 * due", only when the work behind it was read. A failed assigned list, or a
 * failed course read without a next lesson, greets the learner instead.
 */
export function todayHeading(today) {
  const unread = today.degraded.has('assigned')
    || (today.degraded.has('course_state') && !today.nextLesson);
  return unread ? greetingCopy(today.name) : headingCopy(today.name, todayCount(today));
}

/** The heading with no claim about today's work. */
export function greetingCopy(name) {
  return `Chào ${name || 'bạn'}.`;
}

/** FR-070: "Mục tiêu 6.5 · còn 17 tuần tới ngày thi", or just the target. */
export function goalCopy(goal) {
  if (!goal) return null;
  const band = goal.targetBand.toFixed(1);
  return goal.weeksLeft ? `Mục tiêu ${band} · còn ${goal.weeksLeft} tuần tới ngày thi` : `Mục tiêu ${band}`;
}

/** FR-021 action: resume from a whole minute, else start. */
export function lessonActionCopy(lesson) {
  const minute = lesson.resumeSeconds ? Math.floor(lesson.resumeSeconds / 60) : 0;
  return minute > 0 ? `Học tiếp từ phút ${minute}` : 'Bắt đầu bài';
}

/** "12 phút" for a video length; null when unknown. */
export function minutesCopy(seconds) {
  if (!seconds) return null;
  return `${Math.max(1, Math.round(seconds / 60))} phút`;
}

const CREDIT_LABELS = {
  online: 'Lượt chấm AI của khoá',
  class: 'Lượt chấm AI lớp cấp cho bạn · cấp kèm mã lớp',
};

/** FR-024 rows: one per source the server named, each with its label. */
export function creditRows(credits) {
  if (!credits) return [];
  if (credits.rows.length) {
    return credits.rows.map((row) => ({ ...row, label: CREDIT_LABELS[row.kind] }));
  }
  return [{ kind: 'total', remaining: credits.total, label: 'Lượt chấm AI còn' }];
}

/**
 * D-311 / CREDIT-BALANCE-BY-SKILL-1: scope line for Today's shared credit card.
 * Single skill → "N lượt Writing" / "N lượt Speaking"; multiple → "N lượt (tổng)".
 */
export function creditTotalLabel(credits) {
  if (!credits || !Number.isInteger(credits.total) || credits.total <= 0) return null;
  const bySkill = credits.bySkill;
  if (!bySkill || !Number.isInteger(bySkill.writing) || !Number.isInteger(bySkill.speaking)) return null;
  if (bySkill.writing === credits.total && bySkill.speaking === 0) return `${credits.total} lượt Writing`;
  if (bySkill.speaking === credits.total && bySkill.writing === 0) return `${credits.total} lượt Speaking`;
  if (bySkill.writing > 0 && bySkill.speaking > 0) return `${credits.total} lượt (tổng)`;
  return null;
}

/** True when the class source is present (class wording under the number). */
export function hasClassCredits(credits) {
  return Boolean(credits?.rows.some((row) => row.kind === 'class'));
}

const ORDER_LABELS = {
  awaiting_transfer: 'Chờ chuyển khoản',
  transfer_reported: 'Đã báo chuyển khoản · chờ xác nhận',
  needs_info: 'Cần bổ sung thông tin',
};

export function orderStatusCopy(status) {
  return ORDER_LABELS[status] || null;
}

const VN_DATE = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric',
});

const VN_DAY_MONTH = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit',
});

/** dd/mm/yyyy in Vietnam time; null for an unreadable value. */
export function vnDateCopy(value) {
  const time = Date.parse(textOf(value));
  return Number.isFinite(time) ? VN_DATE.format(new Date(time)) : null;
}

/** dd/mm in Vietnam time (`Asia/Ho_Chi_Minh`); null for an unreadable value. */
export function vnDayMonthCopy(value) {
  const raw = textOf(value);
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00+07:00` : raw;
  const time = Date.parse(normalized);
  if (!Number.isFinite(time)) return null;
  const parts = VN_DAY_MONTH.formatToParts(new Date(time));
  const day = parts.find((p) => p.type === 'day')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  return day && month ? `${day}/${month}` : null;
}

function parseExpiryMs(value) {
  const raw = textOf(value);
  if (!raw) return Number.POSITIVE_INFINITY;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00+07:00` : raw;
  const time = Date.parse(normalized);
  return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
}

/** Headline copy for `credits_upcoming` banner (RENEW-CREDITS-USABLE-FROM-1 / D-285). */
export function creditsUpcomingCopy(credits) {
  const count = countOf(credits?.upcomingBalance) ?? 0;
  const from = vnDayMonthCopy(credits?.upcomingFrom);
  if (count > 0 && from) return `Lượt của kỳ mới (${count}) dùng được từ ${from}.`;
  if (count > 0) return `Lượt của kỳ mới (${count}) chưa tới ngày bắt đầu.`;
  if (from) return `Lượt của kỳ mới dùng được từ ${from}.`;
  return 'Lượt của kỳ mới chưa tới ngày bắt đầu.';
}

/**
 * Derive headline, body copy, and optional renewal href for `expiring` / `expired`
 * banners (TODAY-ACCESS-RENEW-1 / D-273). Returns `null` when `'access'` is in
 * `degraded` or `banner` is not an expiry banner.
 */
export function accessBannerView(today) {
  if (!today || today.degraded?.has('access')) return null;
  if (today.banner !== 'expiring' && today.banner !== 'expired') return null;

  const online = listOf(today.access).filter(
    (item) => item && item.kind === 'online' && item.state !== 'revoked' && item.title,
  );

  let candidates;
  if (today.banner === 'expiring') {
    const renewable = online.filter((item) => item.state !== 'expired' && item.canRenew);
    candidates = renewable.length > 0
      ? renewable
      : online.filter((item) => item.state !== 'expired');
  } else {
    candidates = online.filter((item) => item.state === 'expired');
  }

  const body = today.banner === 'expiring'
    ? 'Đăng ký lại trước ngày hết hạn để giữ tiến độ và lượt chấm.'
    : 'Đăng ký lại để học tiếp bài trong lộ trình.';

  if (!candidates.length) {
    return {
      headline: today.banner === 'expiring'
        ? 'Khoá học của bạn sắp hết hạn.'
        : 'Khoá học của bạn đã hết hạn.',
      body,
      renewHref: null,
    };
  }

  const hasRenewAction = (item) => Boolean(item.canRenew && item.state !== 'revoked' && item.productSlug);
  const sorted = [...candidates].sort((a, b) => {
    const aCan = hasRenewAction(a) ? 0 : 1;
    const bCan = hasRenewAction(b) ? 0 : 1;
    if (aCan !== bCan) return aCan - bCan;
    return parseExpiryMs(a.expiresAt) - parseExpiryMs(b.expiresAt);
  });
  const primary = sorted[0];
  const extraCount = sorted.length - 1;
  const more = extraCount > 0 ? ` và ${extraCount} khoá khác` : '';
  const date = vnDayMonthCopy(primary.expiresAt);
  const label = courseLabel(primary.title, { capital: true });

  let headline;
  if (today.banner === 'expiring') {
    const days = primary.daysLeft !== null ? ` (còn ${primary.daysLeft} ngày)` : '';
    headline = date
      ? `${label} hết hạn ngày ${date}${days}${more}.`
      : `${label} sắp hết hạn${days}${more}.`;
  } else {
    headline = date
      ? `${label} đã hết hạn ngày ${date}${more}.`
      : `${label} đã hết hạn${more}.`;
  }

  const renewHref = primary.canRenew && primary.state !== 'revoked' && primary.productSlug
    ? enrollHref(primary.productSlug, true)
    : null;

  return { headline, body, renewHref };
}

const RESUME_LABELS = {
  speaking: 'Speaking', reading: 'Reading', listening: 'Listening', dictation: 'Chép chính tả',
  writing: 'Writing · bản nháp',
};

export function resumeKindCopy(kind) {
  return RESUME_LABELS[kind] || '';
}

/**
 * The rows of FR-022's block, from rows already normalized by
 * `my-class-model` (a row the class boundary refused is null and dropped).
 * Overdue uses the server's rule: missing, or the deadline has passed. The
 * server already sorted (overdue first, then nearest deadline) and capped.
 */
export function assignedRows(rows, now = Date.now()) {
  return rows.filter(Boolean).map((row) => {
    const due = Date.parse(row.assignment?.dueAt || '');
    return { row, overdue: Boolean(row.isMissing) || (Number.isFinite(due) && due < now) };
  });
}

/**
 * Lead sentence for the `no_course` block based on which learner routes are live.
 * Avoids calling practice free because trial grading has a daily limit.
 */
export function noCourseLead({ courses, activate, practice, library }) {
  if (courses && activate) {
    return 'Bắt đầu một khoá để có lộ trình và lượt chấm AI, hoặc nhập mã kích hoạt nếu giáo viên đã gửi cho bạn.';
  }
  if (courses) {
    return 'Bắt đầu một khoá để có lộ trình và lượt chấm AI.';
  }
  if (activate) {
    return 'Nếu giáo viên đã gửi mã kích hoạt, nhập mã để mở khoá học của lớp.';
  }
  if (practice && library) {
    return 'Trong lúc này, bạn vẫn luyện tập được và đọc thư viện miễn phí.';
  }
  if (practice) {
    return 'Trong lúc này, bạn vẫn luyện tập được.';
  }
  if (library) {
    return 'Trong lúc này, bạn vẫn đọc thư viện miễn phí được.';
  }
  return null;
}

/**
 * True when `Assigned` has at least one visible item, count, or mock exam.
 * Malformed raw rows inside `assigned` are dropped by `normalizeClassAssignment`
 * before checking.
 */
export function hasAssignedWork(today) {
  if (!today) return false;
  const rows = assignedRows(listOf(today.assigned).map(normalizeClassAssignment));
  return (
    rows.length > 0
    || (today.dueLater || 0) > 0
    || (today.overdueOld || 0) > 0
    || listOf(today.mockExams).length > 0
    || isDegraded(today.degraded, 'mock_exams')
  );
}

/**
 * True when a learning/first_day screen has no course lesson, completed
 * course, or assigned work (and neither assigned nor course data is degraded), so the
 * empty-day navigation fallback should appear.
 */
export function emptyDay(today) {
  if (!today) return false;
  return (
    (today.state === 'learning' || today.state === 'first_day')
    && !today.nextLesson
    && !today.completedCourse
    && !hasAssignedWork(today)
    && !today.degraded?.has('assigned')
    && !today.degraded?.has('mock_exams')
    // A failed lesson/progress read is not "no lesson" (D-337 HOLD).
    && !today.degraded?.has('course_state')
  );
}

/**
 * TODAY-ONLINE-NO-LESSONS-1 (D-337): an empty day for a learner with no class
 * and a live online course (active or expiring) reads as "the course has no
 * new lesson yet", not as missing class homework.
 */
export function emptyDayOnlineOnly(today) {
  return emptyDay(today)
    && today.hasClass === false
    && listOf(today.access).some((item) => item?.kind === 'online' && (item.state === 'active' || item.state === 'expiring'));
}
