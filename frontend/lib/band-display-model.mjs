// RESULTSHEET-0065 plan 5.1 / FR-054: when a band, a partial score or an
// Overall may be shown. Pure; every sheet and Today use the same functions.

export const SKILL_ORDER = Object.freeze(['listening', 'reading', 'writing', 'speaking']);
const SKILL_LABEL = Object.freeze({ listening: 'Listening', reading: 'Reading', writing: 'Writing', speaking: 'Speaking' });
const FULL_QUESTIONS = 40;
const NO_OVERALL_KINDS = new Set(['mini', 'mini_test', 'single_skill', 'full_skill', 'skill']);

export function isValidBand(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 9
    && Number.isInteger(value * 2);
}

/** Mean of the bands to the nearest half band, a quarter rounding up. */
export function ieltsOverall(bands) {
  const mean = bands.reduce((a, b) => a + b, 0) / bands.length;
  return Math.floor(mean * 2 + 0.5 + 1e-9) / 2;
}

function whole(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * One skill's line. Input per skill:
 * writing `{status, overall_band_score}`, speaking `{band}`,
 * listening/reading `{band, correct, total}`.
 * -> {kind:'band', value} | {kind:'partial', correct, total, text} | {kind:'missing', text}
 */
export function skillBandLine(skill, data) {
  const row = data && typeof data === 'object' ? data : {};
  if (skill === 'writing') {
    if (row.status === 'delivered' && isValidBand(row.overall_band_score)) {
      return { kind: 'band', value: row.overall_band_score };
    }
    return { kind: 'missing', text: 'Chưa có bài đã chấm' };
  }
  if (skill === 'speaking') {
    return isValidBand(row.band)
      ? { kind: 'band', value: row.band }
      : { kind: 'missing', text: 'Chưa có buổi đã chấm' };
  }
  if (skill === 'listening' || skill === 'reading') {
    const total = whole(row.total);
    const correct = whole(row.correct);
    if (total != null && total >= FULL_QUESTIONS && isValidBand(row.band)) {
      return { kind: 'band', value: row.band };
    }
    if (total != null && total > 0 && correct != null && correct <= total) {
      return { kind: 'partial', correct, total, text: `Đúng ${correct} trên ${total} câu` };
    }
    return {
      kind: 'missing',
      text: `Chưa đủ bài. Cần ít nhất một đề đủ ${FULL_QUESTIONS} câu để có band ${SKILL_LABEL[skill]}.`,
    };
  }
  return { kind: 'missing', text: '' };
}

/**
 * FR-054. `result`: `{is_assigned, assigned_skills|null, test_kind?, skills:[{skill, band}],
 * overall?, overall_readiness?:{banded_skill_count, overall_min_skills}}`.
 * -> {kind:'band', value} | {kind:'pending', skills:[code…], text} | null
 */
export function overallLine(result) {
  const r = result && typeof result === 'object' ? result : null;
  if (!r || r.is_assigned !== true) return null;
  if (NO_OVERALL_KINDS.has(r.test_kind)) return null;
  if (r.assigned_skills != null) {
    if (!Array.isArray(r.assigned_skills) || !SKILL_ORDER.every((s) => r.assigned_skills.includes(s))) return null;
  }
  const bands = new Map();
  for (const row of Array.isArray(r.skills) ? r.skills : []) {
    if (SKILL_ORDER.includes(row?.skill) && isValidBand(row.band)) bands.set(row.skill, row.band);
  }
  const pending = SKILL_ORDER.filter((s) => !bands.has(s));
  const ready = r.overall_readiness && typeof r.overall_readiness === 'object' ? r.overall_readiness : null;
  const min = ready ? whole(ready.overall_min_skills) : null;
  const counted = ready ? whole(ready.banded_skill_count) : null;
  // FR-054: a number only on the backend's own readiness, never from counting bands here.
  const confirmed = min != null && min >= SKILL_ORDER.length && counted != null && counted >= min;
  if (pending.length === 0 && confirmed) {
    const value = isValidBand(r.overall) ? r.overall : ieltsOverall(SKILL_ORDER.map((s) => bands.get(s)));
    return { kind: 'band', value };
  }
  if (pending.length === 0) {
    return { kind: 'pending', skills: [], text: 'Chưa có Overall: còn chờ hệ thống xác nhận điểm' };
  }
  return {
    kind: 'pending',
    skills: pending,
    text: `Chưa có Overall: còn chờ chấm ${pending.map((s) => SKILL_LABEL[s]).join(', ')}`,
  };
}
