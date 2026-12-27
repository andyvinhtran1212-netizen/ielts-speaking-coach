// Lộ trình page model (LEARNERCORE-0063 amendment 1, FR-030…FR-037).
// Pure functions over `GET /api/student/course` and the COURSELESSON-0064
// lessons response; the component only draws what these return.

import { formatRenewalStart } from './account-model.mjs';

const DEGRADABLE = new Set(['online', 'other_products', 'class', 'assigned_open']);
const LESSON_STATES = { done: 'Đã xong', current: 'Đang học', next: 'Tiếp theo', todo: 'Chưa làm' };

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function int(value) {
  return Number.isInteger(value) ? value : null;
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function onlineRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = text(raw.course_code);
  if (!code || (raw.state !== 'active' && raw.state !== 'expired')) return null;
  const done = int(raw.progress?.done);
  const total = int(raw.progress?.total);
  return {
    code,
    slug: text(raw.product_slug),
    // Every product of this course the learner holds; an older backend sends one.
    slugs: [...list(raw.product_slugs), raw.product_slug].map(text).filter(Boolean),
    title: text(raw.title) || code,
    expired: raw.state === 'expired',
    startsAt: text(raw.starts_at),
    daysLeft: raw.state === 'active' ? int(raw.days_left) : null,
    canRenew: raw.can_renew === true,
    renewOrderCode: text(raw.renew_order_code),
    progress: done !== null && total !== null && total > 0 ? { done, total } : null,
    creditsLeft: int(raw.credits_left),
    nextStartsAt: text(raw.next_starts_at),
    nextCredits: int(raw.next_credits),
  };
}

function grantedRow(raw) {
  const code = text(raw?.course_code);
  return code ? [{ code, title: text(raw.title) || code }] : [];
}

/** The page payload, or null when it is outside the contract. */
export function normalizeCourse(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!Array.isArray(value.online) || typeof value.has_class !== 'boolean') return null;
  const klass = value.class && typeof value.class === 'object' ? value.class : null;
  return {
    online: value.online.map(onlineRow).filter(Boolean),
    others: list(value.other_products).flatMap((raw) => {
      const slug = text(raw?.slug);
      if (!slug || (raw.status !== 'open' && raw.status !== 'coming_soon')) return [];
      return [{ slug, title: text(raw.title) || slug, comingSoon: raw.status === 'coming_soon' }];
    }),
    klass: klass ? {
      name: text(klass.name),
      teacher: text(klass.teacher_name),
      courseTitle: text(klass.course_title),
    } : null,
    // D-681: the courses granted through a class or for re-practice, with or
    // without a class. A server from before the change only fills the class one.
    granted: list(Array.isArray(value.repractice) ? value.repractice : klass?.repractice).flatMap(grantedRow),
    assignedOpen: Math.max(0, int(value.assigned_open) ?? 0),
    hasClass: value.has_class === true && Boolean(klass),
    selected: text(value.selected),
    degraded: new Set(list(value.degraded).filter((key) => DEGRADABLE.has(key))),
  };
}

// What each `degraded` name empties in the answer. Granted courses and the
// server's choice come with the learner's own grants (`online`). The catalogue is
// a read of its own; `mergeCourse` leaves the owned courses out of it.
const COURSE_PARTS = {
  online: ['online', 'granted', 'selected'],
  other_products: ['others'],
  class: ['klass', 'hasClass'],
  assigned_open: ['assignedOpen'],
};

/**
 * Item 696: a quiet re-read laid over the page on screen, part by part. A part
 * that failed this time keeps what is shown; every other part is the new one.
 */
export function mergeCourse(shown, fresh) {
  const merged = { ...fresh, degraded: new Set(fresh.degraded) };
  for (const [part, fields] of Object.entries(COURSE_PARTS)) {
    if (!fresh.degraded.has(part) || shown.degraded.has(part)) continue;
    for (const field of fields) merged[field] = shown[field];
    merged.degraded.delete(part);
  }
  // A catalogue sent while the owned courses could not be read still lists them.
  merged.others = merged.others.filter(({ slug }) => !merged.online.some((row) => row.slugs.includes(slug)));
  return merged;
}

/**
 * FR-030: where the "Các khoá và bài học" card goes, on all three pages of the
 * section. The nav item stays `/course`, so a class learner still lands on the
 * assigned work from there.
 */
export const COURSES_TAB_HREF = '/course?view=all';

/**
 * FR-035: a class learner with no online grant at all goes to the assigned
 * work, unless `?course=` names a course granted to them (D-681) or the page
 * was opened from its own card (`?view=all`).
 */
export function shouldRedirectToAssigned(course, requested = null, view = null) {
  if (view === 'all') return false;
  if (requested && course.granted.some((row) => row.code === requested)) return false;
  return course.hasClass && course.online.length === 0
    && !course.degraded.has('online') && !course.degraded.has('class');
}

/** "Bài được giao (n)"; n = 0 shows no number (FR-030). */
export function assignedCardLabel(count) {
  return count > 0 ? `Bài được giao (${count})` : 'Bài được giao';
}

/** True when an online course row only has a term starting in the future. */
export function isFutureOnlineRow(row, nowMs = Date.now()) {
  if (!row || row.expired || !row.startsAt) return false;
  const ms = Date.parse(row.startsAt);
  return Number.isFinite(ms) && ms > nowMs;
}

/** One meta line of an online row (FR-031, FR-037, COURSE-RENEWED-TWO-ROWS-1). */
export function onlineMeta(row, nowMs = Date.now()) {
  if (isFutureOnlineRow(row, nowMs)) {
    const start = formatRenewalStart(row.startsAt);
    return start ? `Mở từ ${start.short}` : 'Chưa mở';
  }
  const parts = [];
  if (row.expired) parts.push('Đã hết hạn');
  else if (row.daysLeft !== null) parts.push(`còn ${row.daysLeft} ngày`);
  if (row.progress) parts.push(`${row.progress.done}/${row.progress.total} bài`);
  if (row.creditsLeft !== null) parts.push(`Còn ${row.creditsLeft} lượt chấm AI`);
  return parts.join(' · ');
}

/** Secondary line when a running course already has a registered next term. */
export function onlineNextTermLine(row, nowMs = Date.now()) {
  if (!row || row.expired || isFutureOnlineRow(row, nowMs) || !row.nextStartsAt) return null;
  const start = formatRenewalStart(row.nextStartsAt);
  if (!start) return null;
  if (Number.isInteger(row.nextCredits) && row.nextCredits > 0) {
    return `Đã đăng ký kỳ sau, từ ${start.short}: thêm ${row.nextCredits} lượt chấm AI.`;
  }
  return `Đã đăng ký kỳ sau, từ ${start.short}.`;
}

/** "Lớp A"; a name that already starts with "Lớp" is kept as it is. */
function classTitle(name) {
  return /^lớp(\s|$)/i.test(name.normalize('NFC')) ? name : `Lớp ${name}`;
}

/** Class line: "Lớp A · giáo viên Cô Lan · IELTS 6.5", missing parts left out. */
export function classMeta(klass) {
  return [
    klass.name ? classTitle(klass.name) : null,
    klass.teacher ? `giáo viên ${klass.teacher}` : null,
    klass.courseTitle,
  ].filter(Boolean).join(' · ');
}

/** On `/course?course=…`: open the page at the lessons of that course. */
export const LESSONS_HASH = '#bai-hoc';

/**
 * The course whose lessons are listed (FR-034): `?course=` when it names a
 * course on the page, else `?product=` matching one of `course.online[].slugs`, else the
 * server's choice, else the first online course, else a granted course.
 */
export function selectedCourse(course, requested, requestedProduct = null) {
  const codes = [...course.online.map((row) => row.code),
    ...course.granted.map((row) => row.code)];
  if (requested && codes.includes(requested)) return requested;
  if (requestedProduct) {
    const match = course.online.find((row) => row.slugs.includes(requestedProduct));
    if (match) return match.code;
  }
  if (course.selected && codes.includes(course.selected)) return course.selected;
  return codes[0] ?? null;
}

export function lessonStateCopy(state) {
  return LESSON_STATES[state] ?? null;
}

/** Stages with at least one lesson; null when the response is outside the contract. */
export function normalizeLessons(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.stages)) return null;
  const stages = value.stages.flatMap((stage) => {
    const lessons = list(stage?.lessons).flatMap((raw) => {
      const code = text(raw?.lesson_code);
      if (!code) return [];
      return [{
        code,
        no: int(raw.lesson_no),
        title: text(raw.title) || code,
        state: lessonStateCopy(raw.state) ?? 'Chưa làm',
        gate: text(raw.gate?.text_vi),
      }];
    });
    return lessons.length ? [{ no: int(stage.stage_no), title: text(stage.title), lessons }] : [];
  });
  return { comingSoon: value.coming_soon === true || stages.length === 0, stages };
}

/** How a lessons call failed: `expired` (403 course_access_expired), `soon` (404), else `error`. */
export function lessonsFailure(caught) {
  const status = caught?.status;
  const code = caught?.code ?? caught?.detail?.error_code ?? null;
  if (status === 403 && code === 'course_access_expired') return 'expired';
  if (status === 404) return 'soon';
  return 'error';
}
