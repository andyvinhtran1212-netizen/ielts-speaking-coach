// Pure helpers for /account (LEARNERCORE-0063 FR-060, FR-087).
//
// The page only prints what G04 returns: course rows from `GET /api/me/courses`,
// the credit history from `GET /api/me/credits` (labels are the server's
// `label_vi`, the balance column is the server's `balance_after`). Nothing here
// adds or subtracts credits, and nothing invents a value G04 did not send: a
// missing field means the line is left out, never a 0 or a dash.

const VN_DATE = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

const VN_DAY_MONTH = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
});

const VN_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** dd/mm/yyyy in Vietnam time, or null for a missing or unreadable value. */
export function formatVnDate(iso) {
  if (typeof iso !== 'string' || !iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return VN_DATE.format(new Date(ms));
}

/**
 * Renewal term start formatted in Vietnam time (`Asia/Ho_Chi_Minh`) after
 * adding 1 second (so `23:59:59.999999+07:00` after mig 518 displays the next
 * calendar day as `00:00`). Midnight returns date only; non-midnight includes
 * HH:MM (`"15:30, ngày 04/02"` / `"15:30, ngày 04/02/2027"`).
 */
export function formatRenewalStart(iso) {
  if (typeof iso !== 'string') return null;
  const raw = iso.trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [, year, month, day] = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return {
      dayMonth: `${day}/${month}`,
      fullDate: `${day}/${month}/${year}`,
      short: `${day}/${month}`,
      full: `${day}/${month}/${year}`,
      isMidnight: true,
    };
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  const parts = VN_PARTS.formatToParts(new Date(ms + 1000));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const day = get('day');
  const month = get('month');
  const year = get('year');
  const hour = get('hour');
  const minute = get('minute');
  if (!day || !month || !year || !hour || !minute) return null;
  const dayMonth = `${day}/${month}`;
  const fullDate = `${day}/${month}/${year}`;
  const isMidnight = hour === '00' && minute === '00';
  return {
    dayMonth,
    fullDate,
    short: isMidnight ? dayMonth : `${hour}:${minute}, ngày ${dayMonth}`,
    full: isMidnight ? fullDate : `${hour}:${minute}, ngày ${fullDate}`,
    isMidnight,
  };
}

/** dd/mm in Vietnam time (`Asia/Ho_Chi_Minh`), or null for a missing or unreadable value. */
export function formatVnDayMonth(iso) {
  if (typeof iso !== 'string') return null;
  const raw = iso.trim();
  if (!raw) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00+07:00` : raw;
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) return null;
  const parts = VN_DAY_MONTH.formatToParts(new Date(ms));
  const day = parts.find((p) => p.type === 'day')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  return day && month ? `${day}/${month}` : null;
}

const int = (v) => (Number.isInteger(v) ? v : null);

// ACCOUNT-LEGACY-CODE-LABEL-1 (D-259): a legacy activation code row names the
// skills it opens, in a fixed order. Only these four keys are printed: an
// unknown key (mock, flashcard…) is dropped, never shown raw. Nothing left, or
// no `features` at all (an older backend), gives plain "Mã kích hoạt".
const LEGACY_CODE_SKILLS = Object.freeze([
  ['speaking', 'Speaking'], ['writing', 'Writing'], ['reading', 'Reading'], ['listening', 'Listening'],
]);
function legacyCodeTitle(features) {
  const known = new Set(Array.isArray(features) ? features.filter((f) => typeof f === 'string') : []);
  const labels = LEGACY_CODE_SKILLS.filter(([key]) => known.has(key)).map(([, label]) => label);
  return labels.length ? `Mã kích hoạt · ${labels.join(' + ')}` : 'Mã kích hoạt';
}

function normalizeCourse(row) {
  if (!row || typeof row !== 'object') return null;
  const credits = row.credits && typeof row.credits === 'object' ? row.credits : {};
  const rawTitle = String(row.title || row.short_title || row.course_code || '').trim();
  const title = rawTitle || (row.source === 'legacy_access_code' ? legacyCodeTitle(row.features) : 'Khoá học');
  return {
    code: typeof row.course_code === 'string' ? row.course_code : '',
    slug: typeof row.product_slug === 'string' && row.product_slug.trim() ? row.product_slug.trim() : null,
    title,
    kind: row.kind ?? null,
    state: row.state,
    startsAt: typeof row.starts_at === 'string' ? row.starts_at : null,
    expiresAt: typeof row.expires_at === 'string' ? row.expires_at : null,
    daysLeft: int(row.days_left),
    canRenew: row.can_renew === true,
    renewOrderCode: typeof row.renew_order_code === 'string' ? row.renew_order_code : null,
    balance: int(credits.balance),
    usableFrom: typeof credits.usable_from === 'string' ? credits.usable_from : null,
    carryBalance: int(credits.carry_balance),
    carryExpiresAt: typeof credits.carry_expires_at === 'string' ? credits.carry_expires_at : null,
  };
}

function isFutureStart(iso, nowMs) {
  if (typeof iso !== 'string' || !iso.trim()) return false;
  const ms = Date.parse(iso.trim());
  return Number.isFinite(ms) && ms > nowMs;
}

// Running first (fewest days left first, unlimited last), then future (earliest
// start first), then expired (most recently expired first). Revoked rows are
// not the learner's any more.
function byUrgency(nowMs) {
  return (a, b) => {
    const rank = (c) => {
      if (c.state !== 'active') return 2;
      return isFutureStart(c.startsAt, nowMs) ? 1 : 0;
    };
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 0) {
      const da = a.daysLeft ?? Number.POSITIVE_INFINITY;
      const db = b.daysLeft ?? Number.POSITIVE_INFINITY;
      return da - db;
    }
    if (ra === 1) {
      return (Date.parse(a.startsAt || '') || 0) - (Date.parse(b.startsAt || '') || 0);
    }
    return (Date.parse(b.expiresAt || '') || 0) - (Date.parse(a.expiresAt || '') || 0);
  };
}

/**
 * The latest-ending expired term of each course (`canRenew` wins a tie), by
 * course code. Rows without a code are left to the caller.
 */
export function latestExpiredTermByCode(rows) {
  const expiryMs = (c) => {
    if (typeof c.expiresAt !== 'string' || !c.expiresAt) return Number.NEGATIVE_INFINITY;
    const ms = Date.parse(c.expiresAt);
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
  };
  const latest = new Map();
  for (const c of rows) {
    if (!c.code) continue;
    const prev = latest.get(c.code);
    if (!prev) {
      latest.set(c.code, c);
      continue;
    }
    const curMs = expiryMs(c);
    const prevMs = expiryMs(prev);
    if (curMs > prevMs || (curMs === prevMs && !prev.canRenew && c.canRenew)) latest.set(c.code, c);
  }
  return latest;
}

/**
 * `GET /api/me/courses` → the two groups of /account, or null when the payload
 * is not G04's shape (the API is not there yet, or the read failed).
 */
export function normalizeMyCourses(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  const rows = raw.items
    .map(normalizeCourse)
    .filter((c) => c && (c.state === 'active' || c.state === 'expired'));
  const onlineRows = rows.filter((c) => c.kind === 'online');
  const activeOnlineCodes = new Set(
    onlineRows.filter((c) => c.state === 'active' && c.code).map((c) => c.code),
  );
  // Hide expired online terms when a later term exists for the same course
  // (running, future, or a more recently expired term).
  const latestExpiredByCode = latestExpiredTermByCode(
    onlineRows.filter((c) => c.state === 'expired' && !activeOnlineCodes.has(c.code)),
  );
  const visibleOnline = onlineRows.filter((c) => {
    if (c.state !== 'expired' || !c.code) return true;
    if (activeOnlineCodes.has(c.code)) return false;
    return latestExpiredByCode.get(c.code) === c;
  });
  const sort = byUrgency(nowMs);
  const credits = raw.credits && typeof raw.credits === 'object' ? raw.credits : {};
  const byKind = credits.by_kind && typeof credits.by_kind === 'object' ? credits.by_kind : {};
  const bySkillRaw = credits.by_skill && typeof credits.by_skill === 'object' ? credits.by_skill : null;
  const bySkill = bySkillRaw && int(bySkillRaw.writing) !== null && int(bySkillRaw.speaking) !== null
    ? { writing: int(bySkillRaw.writing), speaking: int(bySkillRaw.speaking) }
    : null;
  const total = int(credits.total);
  return {
    online: visibleOnline.sort(sort),
    // `kind: null` is G04's class membership or a legacy class code: a class
    // course, never an online purchase (online rows always carry `kind`).
    classes: rows.filter((c) => c.kind === 'class' || c.kind === 'repractice' || c.kind === null).sort(sort),
    total,
    // Nothing this learner has was ever given credits, so a printed 0 would read
    // as "used up" (0063 FR-024). Revoked rows count, and an absent field is not
    // null: both keep the number.
    noCreditSource: total === 0 && raw.items.length > 0
      && raw.items.every((row) => row?.kind === null && row.credits === null),
    byKind: { online: int(byKind.online), class: int(byKind.class) },
    bySkill,
    contentVisibleUntil: typeof raw.content_visible_until === 'string' ? raw.content_visible_until : null,
  };
}

/** "Bắt đầu DD/MM/YYYY" / "Còn N ngày" / "Đã hết hạn ngày …"; null when G04 sent no date. */
export function courseTimeLine(course, nowMs = Date.now()) {
  if (course.state === 'active') {
    if (isFutureStart(course.startsAt, nowMs)) {
      const start = formatRenewalStart(course.startsAt);
      return start ? `Bắt đầu ${start.full}` : null;
    }
    if (course.daysLeft === null) return null;
    return course.daysLeft <= 0 ? 'Hết hạn hôm nay' : `Còn ${course.daysLeft} ngày`;
  }
  const date = formatVnDate(course.expiresAt);
  return date ? `Đã hết hạn ngày ${date}` : 'Đã hết hạn';
}

/** "{n} lượt chấm AI", or "{n} lượt chấm AI · dùng được từ DD/MM" when usable_from > now. */
export function courseCreditsLine(course, nowMs = Date.now()) {
  if (!course || course.balance === null) return null;
  if (course.balance > 0 && typeof course.usableFrom === 'string' && course.usableFrom) {
    const raw = course.usableFrom.trim();
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00+07:00` : raw;
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms) && ms > nowMs) {
      const start = formatRenewalStart(raw);
      if (start) return `${course.balance} lượt chấm AI · dùng được từ ${start.dayMonth}`;
    }
  }
  return `${course.balance} lượt chấm AI`;
}

/** The carried-credit line (FR-060); null when nothing was carried. */
export function carryLine(course) {
  if (!course.carryBalance || course.carryBalance <= 0) return null;
  const until = formatVnDate(course.carryExpiresAt);
  return until
    ? `Trong đó ${course.carryBalance} lượt chuyển từ kỳ trước, dùng đến hết ${until}.`
    : `Trong đó ${course.carryBalance} lượt chuyển từ kỳ trước.`;
}

/** FR-087: printed only when G04 set a cut-off date. */
export function contentVisibleLine(courses) {
  const until = formatVnDate(courses?.contentVisibleUntil ?? null);
  return until ? `Bài đã nộp và nhận xét xem được đến hết ${until}.` : null;
}

/**
 * D-311 / CREDIT-BALANCE-BY-SKILL-1: "Writing: N · Speaking: M" under the total
 * when the two per-skill usable balances differ; null for shared packages or
 * when per-skill data is absent.
 */
export function creditSkillLine(courses) {
  const bySkill = courses?.bySkill;
  if (!bySkill || !Number.isInteger(bySkill.writing) || !Number.isInteger(bySkill.speaking)) return null;
  if (bySkill.writing === bySkill.speaking) return null;
  return `Writing: ${bySkill.writing} · Speaking: ${bySkill.speaking}`;
}

/** One line per credit source the learner actually has (`credits.by_kind`). */
export function creditSourceLines(courses) {
  const lines = [];
  const { online, class: cls } = courses.byKind;
  if (online !== null && (online > 0 || courses.online.length)) lines.push({ key: 'online', label: 'Từ khoá online', value: online });
  if (cls !== null && (cls > 0 || courses.classes.length)) lines.push({ key: 'class', label: 'Từ khoá của lớp', value: cls });
  return lines;
}

/** `GET /api/me/credits` page → rows to print, or null when unreadable. */
export function normalizeCreditPage(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null;
  const items = raw.items
    .filter((r) => r && typeof r === 'object' && typeof r.label_vi === 'string' && r.label_vi)
    .map((r) => ({
      at: typeof r.at === 'string' ? r.at : null,
      label: r.label_vi,
      delta: int(r.delta),
      balanceAfter: int(r.balance_after),
    }));
  return { items, nextCursor: typeof raw.next_cursor === 'string' && raw.next_cursor ? raw.next_cursor : null };
}

/** "+4" / "−1" for the change column. */
export function formatDelta(delta) {
  if (delta === null) return '';
  return delta > 0 ? `+${delta}` : delta < 0 ? `−${Math.abs(delta)}` : '0';
}

/**
 * Fallback for the "Khoá của lớp" group while G04 is not there: the learner's
 * classes from `GET /api/class/me?summary=true`. A class whose name could not
 * be read is left out rather than printed as an id.
 */
export function classesFromClassMe(raw) {
  if (!raw || typeof raw !== 'object' || raw.has_class !== true || !Array.isArray(raw.classes)) return [];
  return raw.classes
    .filter((c) => c && typeof c.name === 'string' && c.name.trim())
    .map((c) => ({
      id: String(c.id ?? c.name),
      name: c.name.trim(),
      course: c.course && typeof c.course.name === 'string' && c.course.name.trim() ? c.course.name.trim() : null,
    }));
}

/**
 * True when `/api/class/me` says the learner is in a class but could not name
 * every one (`degraded` contains 'class', a row without a name, or no list):
 * the page must warn instead of printing "Bạn chưa ở lớp nào".
 */
export function classMeIncomplete(raw) {
  if (!raw || typeof raw !== 'object' || raw.has_class !== true) return false;
  if (Array.isArray(raw.degraded) && raw.degraded.includes('class')) return true;
  if (!Array.isArray(raw.classes)) return true;
  return raw.classes.some((c) => !c || typeof c.name !== 'string' || !c.name.trim());
}
