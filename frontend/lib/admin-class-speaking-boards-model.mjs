export const SPEAKING_DAILY_DAYS_OPTIONS = Object.freeze([7, 21, 60]);
export const SPEAKING_CELL_STATES = Object.freeze(['done', 'late', 'missing', 'pending', 'none']);

const VALID_CELL_STATES = new Set(SPEAKING_CELL_STATES);
const VALID_FLAG_LEVELS = new Set(['high', 'medium']);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeInt(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function cleanOptionalString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Default window for the daily Speaking grid: 7 days on narrow screens (<600px),
 * 21 days on tablet/desktop.
 */
export function defaultSpeakingDailyDays(viewportWidth) {
  if (isFiniteNumber(viewportWidth) && viewportWidth < 600) return 7;
  return 21;
}

/**
 * Build a safe admin route link to a Speaking session result, or null when missing.
 */
export function speakingSessionHref(sessionId) {
  const cleaned = cleanOptionalString(sessionId);
  if (!cleaned) return null;
  return `/admin/speaking/sessions?session=${encodeURIComponent(cleaned)}`;
}

/**
 * Format YYYY-MM-DD day key as compact DD/MM for the sticky day-group header.
 */
export function formatDayShort(day) {
  if (typeof day !== 'string' || !DAY_RE.test(day)) return typeof day === 'string' ? day : '—';
  const [, month, date] = day.split('-');
  return `${date}/${month}`;
}

/**
 * Format assignment tooltip using title and Vietnam local due date/time.
 */
export function formatTaskTooltip(task) {
  if (!task || typeof task !== 'object') return '';
  const title = cleanOptionalString(task.title) || 'Bài Speaking hằng ngày';
  const due = cleanOptionalString(task.due_at);
  if (!due) return `${title} · ${task.day || ''}`.trim();
  const parsed = new Date(due);
  if (Number.isNaN(parsed.getTime())) return `${title} · ${due}`;
  const formatted = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(parsed);
  return `${title} · Hạn: ${formatted}`;
}

/**
 * Group consecutive daily tasks sharing the same Vietnam day key without reordering columns.
 */
export function groupTasksByDay(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const groups = [];
  for (const task of tasks) {
    const last = groups[groups.length - 1];
    if (last && last.day === task.day) {
      last.tasks.push(task);
    } else {
      groups.push({
        day: task.day,
        label: formatDayShort(task.day),
        tasks: [task],
      });
    }
  }
  return groups;
}

/**
 * Strict guard/parser for GET /admin/cohorts/{id}/speaking-daily.
 * Returns null on missing/malformed contract fields so the UI fails closed.
 */
export function normalizeSpeakingDailyPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.tasks) || !Array.isArray(raw.students)) return null;
  if (!isNonNegativeInt(raw.assignment_count) || typeof raw.stale !== 'boolean') return null;

  const tasks = [];
  for (const item of raw.tasks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const id = cleanOptionalString(item.id);
    const day = cleanOptionalString(item.day);
    if (!id || !day || typeof item.title !== 'string') return null;
    const dueAt = item.due_at == null ? null : cleanOptionalString(item.due_at);
    if (item.due_at != null && dueAt === null) return null;
    tasks.push({ id, title: item.title, day, due_at: dueAt });
  }

  const students = [];
  for (const row of raw.students) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const studentId = cleanOptionalString(row.student_id);
    if (!studentId || typeof row.name !== 'string' || typeof row.activated !== 'boolean') return null;
    if (!Array.isArray(row.cells) || row.cells.length !== tasks.length) return null;
    if (!isNonNegativeInt(row.done) || !isNonNegativeInt(row.missing) || !isNonNegativeInt(row.streak)) return null;
    const avgBand = row.avg_band == null ? null : row.avg_band;
    if (avgBand !== null && !isFiniteNumber(avgBand)) return null;
    const studentCode = row.student_code == null ? null : cleanOptionalString(row.student_code);

    const cells = [];
    for (const cell of row.cells) {
      if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return null;
      if (!VALID_CELL_STATES.has(cell.state)) return null;
      const score = cell.score == null ? null : cell.score;
      if (score !== null && !isFiniteNumber(score)) return null;
      const sessionId = cell.session_id == null ? null : cleanOptionalString(cell.session_id);
      const reason = cell.reason === 'left' || cell.reason === 'no-account' ? cell.reason : null;
      const normalizedCell = { state: cell.state, score, session_id: sessionId };
      if (reason !== null) normalizedCell.reason = reason;
      cells.push(normalizedCell);
    }

    students.push({
      student_id: studentId,
      name: row.name,
      student_code: studentCode,
      activated: row.activated,
      cells,
      done: row.done,
      missing: row.missing,
      streak: row.streak,
      avg_band: avgBand,
    });
  }

  return {
    tasks,
    students,
    assignment_count: raw.assignment_count,
    stale: raw.stale,
  };
}

function normalizeFlagList(rawList) {
  if (!Array.isArray(rawList)) return null;
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const code = cleanOptionalString(item.code);
    const label = cleanOptionalString(item.label);
    const why = cleanOptionalString(item.why);
    if (!code || !label || !why || !VALID_FLAG_LEVELS.has(item.severity)) return null;
    const action = item.action == null ? null : cleanOptionalString(item.action);
    out.push({ code, severity: item.severity, label, why, action });
  }
  return out;
}

/**
 * Strict guard/parser for GET /admin/cohorts/{id}/speaking-performance.
 * Keeps exact backend Vietnamese flag labels & explanations (never translates codes).
 */
export function normalizeSpeakingPerformancePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.items) || !isNonNegativeInt(raw.assignment_count)) return null;

  const items = [];
  for (const row of raw.items) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const studentId = cleanOptionalString(row.student_id);
    if (!studentId || typeof row.name !== 'string' || typeof row.activated !== 'boolean') return null;
    if (
      !isNonNegativeInt(row.assigned)
      || !isNonNegativeInt(row.submitted)
      || !isNonNegativeInt(row.late)
      || !isNonNegativeInt(row.missing)
    ) {
      return null;
    }
    if (!Array.isArray(row.bands) || !row.bands.every(isFiniteNumber)) return null;
    const latestBand = row.latest_band == null ? null : row.latest_band;
    const avgBand = row.avg_band == null ? null : row.avg_band;
    if ((latestBand !== null && !isFiniteNumber(latestBand)) || (avgBand !== null && !isFiniteNumber(avgBand))) {
      return null;
    }
    const studentFlags = normalizeFlagList(row.student_flags);
    const workFlags = normalizeFlagList(row.work_flags);
    if (!studentFlags || !workFlags) return null;
    const flagLevel = row.flag_level == null ? null : row.flag_level;
    if (flagLevel !== null && !VALID_FLAG_LEVELS.has(flagLevel)) return null;
    const studentCode = row.student_code == null ? null : cleanOptionalString(row.student_code);

    items.push({
      student_id: studentId,
      name: row.name,
      student_code: studentCode,
      activated: row.activated,
      assigned: row.assigned,
      submitted: row.submitted,
      late: row.late,
      missing: row.missing,
      bands: row.bands,
      latest_band: latestBand,
      avg_band: avgBand,
      student_flags: studentFlags,
      work_flags: workFlags,
      flag_level: flagLevel,
    });
  }

  return {
    items,
    assignment_count: raw.assignment_count,
    kinds: Array.isArray(raw.kinds) ? raw.kinds.filter((k) => typeof k === 'string') : [],
    stale: typeof raw.stale === 'boolean' ? raw.stale : false,
  };
}
